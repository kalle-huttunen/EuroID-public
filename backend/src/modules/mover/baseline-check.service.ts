/**
 * What the check of one backfilled access baseline asks the targets (BaselineCheckPlan). Read
 * only: it writes nothing, and never looks at the identity's verification record (the removal
 * workflow asks for the same plan while that record is in `removing`).
 *
 * Candidates are the entitlements an ACTIVE policy of the tenant can grant and the current
 * profile's policies do not (PolicyEngineService.managedAccessFor, unjustifiedGrants), without
 * what an active access request of the identity grants (withoutRequestGrants), per target system
 * that is active on the canvas, that the mover changes, and that the identity is provisioned to
 * (sameSystem: the canvas's `entra` is the entry `entra-id`).
 */
import { Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import type { Model } from 'mongoose';
import { EmploymentType, type StandardUserDto } from '@shared/dtos/standard-user.dto';
import type {
  BaselineCheckPlan,
  BaselineSystemPlan,
  BaselineUnchecked,
} from '@shared/types/baseline-check';
import { candidatesFor, unjustifiedGrants } from '@shared/utils/baseline-check';
import { moverConnectorOf, withoutRequestGrants } from '@shared/utils/entitlement-delta';
import { sameSystem } from '@shared/utils/normalize-system-name';
import { ConfigActivities } from '../../activities/config.activities';
import { activeRequestGrants } from '../access-requests/active-request-grants';
import {
  AccessRequest,
  AccessRequestDocument,
} from '../access-requests/schemas/access-request.schema';
import {
  EntitlementCatalog,
  EntitlementCatalogDocument,
} from '../entitlement-catalog/schemas/entitlement-catalog.schema';
import { provisionedSystems } from '../identity/identity-provisioning.service';
import { IdentityService } from '../identity/identity.service';
import { PolicyEngineService } from '../policy/policy-engine.service';
import { HR_MOVER_INACTIVE_STATUSES } from './hr-mover-changes';

const MACHINE_TYPES: readonly string[] = [
  EmploymentType.SERVICE_ACCOUNT,
  EmploymentType.ADMIN_ACCOUNT,
];

@Injectable()
export class BaselineCheckService {
  constructor(
    private readonly identityService: IdentityService,
    private readonly policyEngine: PolicyEngineService,
    private readonly configActivities: ConfigActivities,
    // Read only: what an active access request of the identity grants stays
    @InjectModel(AccessRequest.name)
    private readonly accessRequestModel: Model<AccessRequestDocument>,
    @InjectModel(EntitlementCatalog.name)
    private readonly catalogModel: Model<EntitlementCatalogDocument>,
  ) {}

  /**
   * The plan for the identity in the tenant (the caller runs it in that tenant's context):
   * - gone: no such live identity, or its baseline is no longer backfilled
   * - skip: a service or admin account, an identity whose status takes its access away, or a
   *   tenant without an active policy that grants anything (`reason`)
   * - check: the systems to read with their candidates, the provisioned systems the check cannot
   *   read (`unchecked`), and the active access request grants for the filter after the read
   */
  async plan(identityId: string, tenantId: string): Promise<BaselineCheckPlan> {
    const identity = await this.identityService.findIdentityById(identityId);
    if (!identity?.accessBaseline?.backfilledAt) return { outcome: 'gone' };
    const profileFields = (identity.profile ?? {}) as { employmentType?: string; status?: string };

    if (MACHINE_TYPES.includes(String(profileFields.employmentType))) {
      return {
        outcome: 'skip',
        reason:
          'A service or admin account: its access does not come from the policies of its own ' +
          "profile (an admin account's comes from its owner's), so it is not checked.",
      };
    }
    if (HR_MOVER_INACTIVE_STATUSES.includes(String(profileFields.status))) {
      return {
        outcome: 'skip',
        reason:
          `The identity is ${String(profileFields.status).toLowerCase()}: its access is going ` +
          'or gone, so it is not checked.',
      };
    }

    const profile = (await this.identityService.buildProfileWithContractsForPolicy(
      identity,
    )) as unknown as StandardUserDto;
    const { grantable, justified } = await this.policyEngine.managedAccessFor(profile, tenantId);
    if (grantable.length === 0) {
      return {
        outcome: 'skip',
        reason:
          'The tenant has no active policy that grants access, so there is nothing the baseline ' +
          'could be checked against.',
      };
    }

    const requestGrants = await activeRequestGrants(
      this.accessRequestModel,
      this.catalogModel,
      tenantId,
      identityId,
    );
    const unjustified = withoutRequestGrants(
      unjustifiedGrants(grantable, justified),
      requestGrants,
    );

    const active = await this.configActivities.getActiveTargetSystems(tenantId);
    const provisioned = provisionedSystems(identity);
    const systems: BaselineSystemPlan[] = [];
    for (const system of active) {
      if (!moverConnectorOf(system)) continue;
      if (!provisioned.some((entry) => sameSystem(entry, system))) continue;
      const plan = candidatesFor(unjustified, justified, system);
      if (!plan.connector || plan.candidates.length === 0) continue;
      systems.push({
        system,
        connector: plan.connector,
        candidates: plan.candidates,
        justified: plan.justified,
      });
    }
    const unchecked: BaselineUnchecked[] = provisioned
      .filter((entry) => moverConnectorOf(entry) && !active.some((s) => sameSystem(s, entry)))
      .map((entry) => ({
        system: entry,
        reason:
          `Provisioned in ${entry}, which is not an active target on the canvas, so its account ` +
          'could not be read.',
      }));
    return { outcome: 'check', systems, unchecked, requestGrants };
  }
}
