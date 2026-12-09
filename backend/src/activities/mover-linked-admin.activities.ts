/**
 * [ACTIVITIES] The linked admin step of a mover run, on the default queue. The removal itself
 * (removeLinkedAdminAccess) runs on each connector's queue: mover-linked-admin-access.activities.ts.
 *
 * - planLinkedAdminChange: what the move removes from the person's linked admin accounts and
 *   what the current profile newly justifies (LinkedAdminChangeService.plan), with the profile
 *   and the "before" side evaluateMoverChange builds. Read only.
 * - recordLinkedAdminOutcome: puts each result on the person's timeline (a removal, a failure
 *   and an account the target no longer has also on the admin identity's own) and in the audit
 *   log, each entry under an event id of its own, `mover-linked-admin:<runId>:<n>`: the timeline
 *   and the audit entries count apart, in the order of `results`, so a retried activity writes
 *   the same ids and the stores' unique indexes keep each entry once. Identity ids only, reasons
 *   with emails masked: no address or name reaches an entry.
 */
import { Injectable } from '@nestjs/common';
import { withTenantContext } from '@infrastructure/multi-tenancy/tenant-context.helper';
import { validateActivityContext } from '@shared/utils/activity-context';
import type { StandardUserDto } from '@shared/dtos/standard-user.dto';
import type {
  MoverLinkedAdminPlan,
  MoverLinkedAdminResult,
  MoverTrigger,
} from '@shared/types/mover';
import { AuditService } from '../modules/audit/audit.service';
import { IdentityService } from '../modules/identity/identity.service';
import { UserEventService } from '../modules/identity/user-event.service';
import { LinkedAdminChangeService } from '../modules/mover/linked-admin-change.service';
import { linkedAdminEntries, type LinkedAdminRun } from './mover-linked-admin-entries';
import { previousSide } from './mover.activities';

/** The actor of the mover run's own events (recordMoverOutcome). */
const ACTOR = 'mover-workflow';

@Injectable()
export class MoverLinkedAdminActivities {
  constructor(
    private readonly identityService: IdentityService,
    private readonly changes: LinkedAdminChangeService,
    private readonly userEvents: UserEventService,
    private readonly audit: AuditService,
  ) {}

  /**
   * The privileged side of the move for the identity with this id in the tenant: the identity's
   * policy profile and that profile with `previousAttributes` (previousSide, as
   * evaluateMoverChange builds them), the access baseline's time for the "before" side. No tier
   * for an identity that is gone or has no profile (evaluateMoverChange has failed that run).
   */
  async planLinkedAdminChange(
    identityId: string,
    previousAttributes: Record<string, unknown>,
    tenantId: string,
    correlationId?: string,
  ): Promise<MoverLinkedAdminPlan> {
    validateActivityContext({ tenantId, correlationId });
    return withTenantContext(
      tenantId,
      async () => {
        const identity = await this.identityService.findIdentityById(identityId);
        if (!identity?.profile) return { tiers: [] };
        const profile = await this.identityService.buildProfileWithContractsForPolicy(identity);
        const side = previousSide(profile, previousAttributes, identity.accessBaseline?.attributes);
        const baselineAt = identity.accessBaseline?.recordedAt;
        return this.changes.plan({
          identity,
          now: profile as unknown as StandardUserDto,
          before: { ...profile, ...side.previous } as unknown as StandardUserDto,
          ...(baselineAt ? { baselineAt: new Date(baselineAt) } : {}),
          tenantId,
        });
      },
      { correlationId },
    );
  }

  /** Put the step's results on record (see the file comment); written in order, awaited. */
  async recordLinkedAdminOutcome(
    identityId: string,
    results: MoverLinkedAdminResult[],
    run: { workflowId: string; runId: string; trigger: MoverTrigger },
    tenantId: string,
    correlationId?: string,
  ): Promise<void> {
    validateActivityContext({ tenantId, correlationId });
    await withTenantContext(
      tenantId,
      async () => {
        const context: LinkedAdminRun = { identityId, ...run };
        const { timeline, audit } = linkedAdminEntries(context, results);
        for (const entry of timeline) {
          await this.userEvents.recordEvent({ ...entry, actor: ACTOR });
        }
        for (const entry of audit) {
          await this.audit.log({ ...entry, actor: ACTOR, tenantId });
        }
      },
      { correlationId },
    );
  }
}
