/**
 * What a move removes from a person's linked admin accounts, and what the new profile justifies
 * that a mover run does not grant (MoverLinkedAdminPlan). Read only: it writes nothing.
 *
 * The managed set: an entitlement is a candidate of the removal only when the policies' evaluation
 * of the previous profile put it into `adminOperations` (an `add` an active policy pushed, after
 * the person's access review exclusions, redirected by the catalog) and the current profile's
 * does not. Nothing an admin account holds otherwise (assigned by hand, a dynamic group, another
 * scope) is ever named, since no read of the account takes part. A removal an active access
 * request of the admin identity grants is left out (the request's own end removes it).
 *
 * The admin accounts are the person's live linked admin identities as onboarding and offboarding
 * see them (findLiveLinkedAdminIdentities, linked-admin-identities.ts): those whose
 * parentIdentityId is the person and those without one that an entry of the person's
 * linkedAdminAccounts names, in the tenant, oldest first, each with its own tier or else the
 * entry's. Onboarding grants to an admin identity an entry names, so a move must see it too. One
 * an entry names whose parentIdentityId is someone else is not the person's (ownsLinkedAdmin) and
 * is not planned; offboarding puts such a link on record. The removal accepts only an admin
 * identity linked to the person by the same rule (isLinkedAdminOf).
 */
import { Inject, Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import type { Model } from 'mongoose';
import type { StandardUserDto } from '@shared/dtos/standard-user.dto';
import {
  POLICY_DECISION_PORT,
  type IPolicyDecisionPort,
} from '@shared/interfaces/policy-decision.port';
import { withoutRequestGrants } from '@shared/utils/entitlement-delta';
import { linkedAdminDelta } from '@shared/utils/linked-admin-delta';
import type { MoverLinkedAdminPlan, MoverLinkedAdminTier } from '@shared/types/mover';
import { Identity, type IdentityDocument } from '../identity/schemas/identity.schema';
import { provisionedSystems } from '../identity/identity-provisioning.service';
import { findLiveLinkedAdminIdentities } from '../identity/linked-admin-identities';
import {
  AccessRequest,
  type AccessRequestDocument,
} from '../access-requests/schemas/access-request.schema';
import {
  EntitlementCatalog,
  type EntitlementCatalogDocument,
} from '../entitlement-catalog/schemas/entitlement-catalog.schema';
import { activeRequestGrants } from '../access-requests/active-request-grants';

export interface LinkedAdminPlanInput {
  identity: Pick<IdentityDocument, '_id' | 'parentIdentityId'>;
  /** The current policy profile. */
  now: StandardUserDto;
  /** The previous policy profile (the mover's "before" side). */
  before: StandardUserDto;
  /** The access baseline's time: review exclusions lifted since still count on the "before" side. */
  baselineAt?: Date;
  tenantId: string;
}

@Injectable()
export class LinkedAdminChangeService {
  constructor(
    @Inject(POLICY_DECISION_PORT) private readonly policies: IPolicyDecisionPort,
    // Read only: the person and its live linked admin identities
    @InjectModel(Identity.name) private readonly identityModel: Model<IdentityDocument>,
    // Read only: a removal an active access request of the admin identity grants stays
    @InjectModel(AccessRequest.name)
    private readonly accessRequestModel: Model<AccessRequestDocument>,
    // Read only: the catalog's name for a requested entitlement a policy names by name
    @InjectModel(EntitlementCatalog.name)
    private readonly catalogModel: Model<EntitlementCatalogDocument>,
  ) {}

  /**
   * Per tier with a change: one entry per live admin identity of the tier (removals without what
   * an active request of that admin identity grants; what is newly justified on the oldest one
   * only, so it is reported once), or one entry without `adminIdentityId` when the person has
   * none of the tier. An entry left with nothing to remove and nothing newly justified is
   * dropped. An identity that is itself an admin account answers no tier.
   */
  async plan(input: LinkedAdminPlanInput): Promise<MoverLinkedAdminPlan> {
    const { identity, tenantId } = input;
    if (identity.parentIdentityId) return { tiers: [] };
    const current = await this.policies.evaluateIntentWithoutSod(input.now, tenantId);
    const previous = await this.policies.evaluateIntentWithoutSod(input.before, tenantId, {
      reviewExclusionsLiftedSince: input.baselineAt,
    });
    const delta = linkedAdminDelta(previous.adminOperations, current.adminOperations);
    if (delta.length === 0) return { tiers: [] };

    const admins = await findLiveLinkedAdminIdentities(
      this.identityModel,
      String(identity._id),
      tenantId,
    );

    const tiers: MoverLinkedAdminTier[] = [];
    for (const tier of delta) {
      const ofTier = admins.filter((admin) => admin.adminTier === tier.adminTier);
      if (ofTier.length === 0) {
        tiers.push({ ...tier, provisionedSystems: [] });
        continue;
      }
      for (const [i, admin] of ofTier.entries()) {
        const adminIdentityId = admin.identityId;
        const grants = await activeRequestGrants(
          this.accessRequestModel,
          this.catalogModel,
          tenantId,
          adminIdentityId,
        );
        const entry: MoverLinkedAdminTier = {
          adminTier: tier.adminTier,
          adminIdentityId,
          provisionedSystems: provisionedSystems(admin),
          toRemove: withoutRequestGrants(tier.toRemove, grants),
          notGranted: i === 0 ? tier.notGranted : [],
          justified: tier.justified,
        };
        if (entry.toRemove.length > 0 || entry.notGranted.length > 0) tiers.push(entry);
      }
    }
    return { tiers };
  }
}
