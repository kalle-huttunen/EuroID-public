import { Injectable, Logger } from '@nestjs/common';
import { ApplicationFailure } from '@temporalio/common';
import { PrivilegedAccessService } from '../modules/privileged-access/privileged-access.service';
import { withTenantContext } from '@infrastructure/multi-tenancy/tenant-context.helper';
import { validateActivityContext } from '@shared/utils/activity-context';
import type { StandardUserDto } from '@shared/dtos/standard-user.dto';
import type { PamSessionTargets } from '@shared/types/pam-session';
import { PamSessionStateService } from '../modules/privileged-access/pam-session-state.service';
import { PamSessionService } from '../modules/privileged-access/pam-session.service';
import { AuditService } from '../modules/audit/audit.service';
import type { ForeignLinkedAdmin } from '../modules/identity/linked-admin-identities';
import {
  adminTierRefusal,
  adminTierRoles,
  mayCreateAdminTier,
} from '../modules/privileged-access/admin-tier-roles';
import type { OnboardingRunRequester } from '../workflows/onboarding-input';

/** Failure type of an admin tier the run's requester may not create (not retried). */
export const ADMIN_TIER_NOT_ALLOWED = 'AdminTierNotAllowed';

export interface GetOrCreateLinkedAdminIdentityResult {
  adminIdentityId: string;
  adminEmail: string;
  adminProfile: StandardUserDto;
}

/** A live linked admin identity of a person being offboarded. */
export interface LinkedAdminIdentity {
  identityId: string;
  email: string;
}

@Injectable()
export class PrivilegedAccessActivities {
  private readonly logger = new Logger(PrivilegedAccessActivities.name);

  constructor(
    private readonly privilegedAccessService: PrivilegedAccessService,
    private readonly sessionState: PamSessionStateService,
    private readonly sessions: PamSessionService,
    private readonly audit: AuditService,
  ) {}

  /**
   * The parent's admin identity of the tier, created when it has none (idempotent).
   *
   * `requester`: the person who started the onboarding run (its input). Their roles must let them
   * create an admin account of the tier by hand (mayCreateAdminTier, the rule of the manual route
   * and of the check before the start); otherwise nothing is created, a warning audit entry
   * ONBOARDING_REFUSED is written (once per run and tier: its eventId) and the activity fails,
   * not retried, naming the tier and the role. The workflow then handles the tier as any failed
   * admin account. Checked here, where the account is made, so no edit of the person or policy
   * change after the start can get a tier past the roles. No requester: no check, as before.
   */
  async getOrCreateLinkedAdminIdentity(
    parentIdentityId: string,
    adminTier: string,
    tenantId?: string,
    correlationId?: string,
    requester?: OnboardingRunRequester,
  ): Promise<GetOrCreateLinkedAdminIdentityResult> {
    validateActivityContext({ tenantId: tenantId ?? '', correlationId });
    return withTenantContext(
      tenantId ?? '',
      async () => {
        if (requester && !mayCreateAdminTier(requester.roles, adminTier)) {
          await this.refuseAdminTier(
            parentIdentityId,
            adminTier,
            requester,
            tenantId ?? '',
            correlationId,
          );
        }
        const adminIdentity = await this.privilegedAccessService.createLinkedAdminIdentity(
          parentIdentityId,
          adminTier,
          tenantId,
        );
        const doc = adminIdentity.toObject ? adminIdentity.toObject() : adminIdentity;
        const adminIdentityId = adminIdentity._id.toString();
        // The admin identity's id on the profile the connectors get: their provisioning events
        // go under it and reach its timeline (provisioningSubject), never under an email
        const profile = { ...doc.profile, _id: adminIdentityId } as unknown as StandardUserDto;
        return {
          adminIdentityId,
          adminEmail: profile.email,
          adminProfile: profile,
        };
      },
      { correlationId },
    );
  }

  /** The audit entry and the failure of a tier the run's requester may not create. */
  private async refuseAdminTier(
    identityId: string,
    adminTier: string,
    requester: OnboardingRunRequester,
    tenantId: string,
    correlationId?: string,
  ): Promise<never> {
    await this.audit.log({
      action: 'ONBOARDING_REFUSED',
      severity: 'warning',
      actor: requester.actor,
      resourceType: 'identity',
      resourceId: identityId,
      resourceName: identityId,
      description:
        `Onboarding of identity ${identityId} left out its ${adminTier} admin account: the ` +
        'person who started the run has roles that may not create it.',
      payload: {
        metadata: {
          identityId,
          adminTier,
          requiredRoles: [...adminTierRoles(adminTier)],
          ...(correlationId ? { correlationId } : {}),
        },
      },
      tenantId,
      ...(correlationId
        ? { eventId: `onboarding-admin-tier-refused:${correlationId}:${adminTier}` }
        : {}),
    });
    throw ApplicationFailure.nonRetryable(
      `${adminTier} admin account not created: the onboarding run was started by a person whose ` +
        `roles may not create it. ${adminTierRefusal(adminTier)} A user with that role can ` +
        'provision it.',
      ADMIN_TIER_NOT_ALLOWED,
    );
  }

  /**
   * Offboarding (patch offboarding:linked-admin-cascade): the person's live linked admin
   * identities, each offboarded before the person's own targets. Their running privileged
   * sessions are told to end first (and the person's own, when the person offboarded is an admin
   * identity), so no session enables an account the offboarding removes; the session disables
   * them on its way out. Signals only: a session that does not run starts nothing.
   *
   * An entry of the person that names another person's admin identity (its parentIdentityId) is a
   * broken link: that identity is left alone and the link goes on record as a warning audit entry
   * with both identity ids (no address, no name), one per offboarding and admin identity (its
   * eventId: the workflow reads them twice and an activity may be retried).
   */
  async getLinkedAdminIdentities(
    parentIdentityId: string,
    tenantId?: string,
    correlationId?: string,
  ): Promise<LinkedAdminIdentity[]> {
    validateActivityContext({ tenantId: tenantId ?? '', correlationId });
    const tid = tenantId ?? '';
    return withTenantContext(
      tid,
      async () => {
        const { admins, foreign } = await this.privilegedAccessService.readLiveLinkedAdmins(
          parentIdentityId,
          tid,
        );
        for (const link of foreign)
          await this.recordForeignLink(parentIdentityId, link, tid, correlationId);
        for (const id of [parentIdentityId, ...admins.map((a) => a.identityId)]) {
          // Best effort: the offboarding must not wait on it. A session that is not reached ends
          // on identity.deleted (PamSessionEndHandler) and never records a deleted identity ACTIVE
          try {
            await this.sessions.endIfRunning(id, tid, 'offboarded');
          } catch (err: unknown) {
            const msg = err instanceof Error ? err.message : String(err);
            this.logger.warn(`Could not tell the privileged session of ${id} to end: ${msg}`);
          }
        }
        return admins;
      },
      { correlationId },
    );
  }

  /** The warning audit entry of a broken link (getLinkedAdminIdentities). */
  private async recordForeignLink(
    identityId: string,
    link: ForeignLinkedAdmin,
    tenantId: string,
    correlationId?: string,
  ): Promise<void> {
    await this.audit.log({
      action: 'LINKED_ADMIN_LINK_MISMATCH',
      severity: 'warning',
      actor: 'offboarding-workflow',
      resourceType: 'identity',
      resourceId: identityId,
      resourceName: identityId,
      description:
        `An entry of identity ${identityId}'s linked admin accounts names admin identity ` +
        `${link.identityId}, whose parent is identity ${link.parentIdentityId}. The offboarding ` +
        'leaves that admin identity alone; correct the entry or the parent link.',
      payload: {
        metadata: {
          adminIdentityId: link.identityId,
          adminParentIdentityId: link.parentIdentityId,
          // The correlation id the caller passed (the offboarding passes its workflow id)
          ...(correlationId ? { correlationId } : {}),
        },
      },
      tenantId,
      ...(correlationId
        ? { eventId: `offboarding-linked-admin-mismatch:${correlationId}:${link.identityId}` }
        : {}),
    });
  }

  // ── Privileged session (privilegedSessionWorkflow): its reads and writes ─────────────

  /** The admin identity's accounts and whether it may be enabled (PamSessionStateService). */
  async getPrivilegedSessionTargets(
    adminIdentityId: string,
    tenantId?: string,
    correlationId?: string,
  ): Promise<PamSessionTargets> {
    validateActivityContext({ tenantId: tenantId ?? '', correlationId });
    return withTenantContext(
      tenantId ?? '',
      () => this.sessionState.sessionTargets(adminIdentityId, tenantId ?? ''),
      { correlationId },
    );
  }

  async markPrivilegedSessionActivating(
    adminIdentityId: string,
    sessionId: string,
    tenantId?: string,
    correlationId?: string,
  ): Promise<void> {
    validateActivityContext({ tenantId: tenantId ?? '', correlationId });
    return withTenantContext(
      tenantId ?? '',
      () => this.sessionState.markActivating(adminIdentityId, sessionId, tenantId ?? ''),
      { correlationId },
    );
  }

  async recordPrivilegedSessionActive(
    adminIdentityId: string,
    sessionId: string,
    durationMs: number,
    tenantId?: string,
    correlationId?: string,
    actor?: string,
  ): Promise<{ live: boolean; expiresAt?: string }> {
    validateActivityContext({ tenantId: tenantId ?? '', correlationId });
    return withTenantContext(
      tenantId ?? '',
      () =>
        this.sessionState.recordActive(
          adminIdentityId,
          sessionId,
          durationMs,
          tenantId ?? '',
          actor,
        ),
      { correlationId },
    );
  }

  async recordPrivilegedSessionFailed(
    adminIdentityId: string,
    sessionId: string,
    reason: string,
    disableFailures: string[],
    tenantId?: string,
    correlationId?: string,
  ): Promise<void> {
    validateActivityContext({ tenantId: tenantId ?? '', correlationId });
    return withTenantContext(
      tenantId ?? '',
      () =>
        this.sessionState.recordFailed(
          adminIdentityId,
          sessionId,
          reason,
          disableFailures,
          tenantId ?? '',
        ),
      { correlationId },
    );
  }

  async recordPrivilegedSessionEnded(
    adminIdentityId: string,
    ended: { reason: string; failures: string[] },
    tenantId?: string,
    correlationId?: string,
    actor?: string,
  ): Promise<void> {
    validateActivityContext({ tenantId: tenantId ?? '', correlationId });
    return withTenantContext(
      tenantId ?? '',
      () => this.sessionState.recordEnded(adminIdentityId, ended, tenantId ?? '', actor),
      { correlationId },
    );
  }

  /**
   * Admin account provisioning (patch admin-account-provisioning:settle-standing-state): a
   * disable-only run for what it may have left enabled, unless a session is open.
   */
  async settleAdminAccountState(
    adminIdentityId: string,
    tenantId?: string,
    correlationId?: string,
  ): Promise<boolean> {
    validateActivityContext({ tenantId: tenantId ?? '', correlationId });
    return withTenantContext(
      tenantId ?? '',
      () => this.privilegedAccessService.settleAfterProvisioning(adminIdentityId, tenantId ?? ''),
      { correlationId },
    );
  }
}
