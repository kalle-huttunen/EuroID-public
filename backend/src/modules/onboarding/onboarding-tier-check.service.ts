/**
 * Who may start an onboarding run: a person may start one only if their roles would let them
 * create, by hand, an admin account of every tier the run would create or grant to
 * (mayCreateAdminTier, admin-tier-roles.ts, the rule POST /privileged-access/:parentId/admin-accounts
 * checks). Runs no person starts (an HR sync, an approved HR joiner batch) are not checked.
 *
 * The run's admin operations are read as the workflow reads them: the identity by the email the
 * run reads it by (getIdentityByEmail), its profile with contracts and its id, the policy
 * engine's evaluation with the PAM split (evaluateIntentWithoutSod: the evaluation
 * PolicyActivities.evaluateUser makes, without its SoD pass and its policy.evaluated event), and
 * the tiers as onboarding groups them (adminOperationsByTier: an operation without a tier counts as
 * TIER_1). A run a BLOCK SoD rule would skip is checked all the same.
 *
 * This is the early answer. The person's evaluation can change between this check and the run's
 * own (an edit of the person, a policy change), so the run carries the person's roles in its
 * input and the activity that makes each admin account refuses a tier they may not create
 * (PrivilegedAccessActivities.getOrCreateLinkedAdminIdentity): that tier is left out with the
 * reason on the person's timeline, whatever changed meanwhile.
 */
import { ForbiddenException, Inject, Injectable } from '@nestjs/common';
import {
  POLICY_DECISION_PORT,
  type IPolicyDecisionPort,
} from '@shared/interfaces/policy-decision.port';
import type { StandardUserDto } from '@shared/dtos/standard-user.dto';
import { adminOperationsByTier } from '../../workflows/onboarding-admin-tiers';
import { IdentityService } from '../identity/identity.service';
import { AuditService } from '../audit/audit.service';
import {
  adminTierRefusal,
  adminTierRoles,
  mayCreateAdminTier,
} from '../privileged-access/admin-tier-roles';

/** The person whose request starts a run: the audit actor and the roles the token carries. */
export interface OnboardingRequester {
  actor: string;
  roles: readonly string[];
}

/** TIER_0 before TIER_1 before TIER_2; another name after them. */
const byTier = (a: string, b: string) => a.localeCompare(b);

@Injectable()
export class OnboardingTierCheckService {
  constructor(
    private readonly identityService: IdentityService,
    @Inject(POLICY_DECISION_PORT) private readonly policies: IPolicyDecisionPort,
    private readonly auditService: AuditService,
  ) {}

  /**
   * Throws a 403 naming the highest tier the requester may not create and the roles that may,
   * after a warning audit entry of the refusal; nothing has started then. Resolves for a run
   * whose evaluation holds no admin operation of such a tier.
   */
  async assertMayOnboard(
    target: { identityId: string; email: string },
    requester: OnboardingRequester,
    tenantId: string,
  ): Promise<void> {
    const identity = await this.identityService.findIdentityByEmail(target.email);
    if (!identity) return;
    const identityId = String(identity._id);
    const profile = {
      ...(await this.identityService.buildProfileWithContractsForPolicy(identity)),
      _id: identityId,
    } as unknown as StandardUserDto;
    const { adminOperations } = await this.policies.evaluateIntentWithoutSod(profile, tenantId);
    const tiers = adminOperationsByTier(
      adminOperations as unknown as Array<Record<string, unknown>>,
    ).map(([tier]) => tier);
    const refused = tiers.filter((tier) => !mayCreateAdminTier(requester.roles, tier)).sort(byTier);
    if (refused.length === 0) return;

    const tier = refused[0];
    await this.auditService.log({
      action: 'ONBOARDING_REFUSED',
      severity: 'warning',
      actor: requester.actor,
      resourceType: 'identity',
      resourceId: identityId,
      resourceName: identityId,
      description:
        `Onboarding of identity ${identityId} refused: it would create or grant to a ${tier} ` +
        `admin account, which the requester's roles may not create.`,
      payload: {
        metadata: {
          identityId,
          adminTier: tier,
          refusedTiers: refused,
          requiredRoles: [...adminTierRoles(tier)],
        },
      },
      tenantId,
    });
    throw new ForbiddenException(
      `Onboarding not started: the policies give this person a ${tier} admin account, and ` +
        `${adminTierRefusal(tier)} Ask a user with that role to provision this person.`,
    );
  }
}
