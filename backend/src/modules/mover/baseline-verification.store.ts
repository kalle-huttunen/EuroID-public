/**
 * The work state of the backfilled baseline check (`baseline_verifications`, one record per
 * tenant and identity; statuses in schemas/baseline-verification.schema.ts). Every query names
 * the tenant it is given and runs in that tenant's context.
 *
 * A record in `removing` belongs to the removal that claimed it: a pass leaves it alone, and only
 * `settle` (or `releaseDecision` after a failed start) moves it on. Verification removes the
 * identity's marker (IdentityService.markAccessBaselineVerified, the one place that does) and
 * writes ACCESS_BASELINE_VERIFIED to the audit log and one entry to the identity timeline, both
 * keyed by an event id per identity, so a repeat writes nothing twice.
 */
import { BadRequestException, ConflictException, Injectable, Logger } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { isValidObjectId, Model, Types } from 'mongoose';
import { withTenantContext } from '@infrastructure/multi-tenancy/tenant-context.helper';
import { DEFAULT_PAGE_SIZE } from '@infrastructure/config/defaults';
import type {
  BaselineCheckPlan,
  BaselineCheckResult,
  BaselineFinding,
  BaselineRemovalOutcome,
  BaselineVerificationStatus,
  BaselineVerifiedAs,
  FindingRef,
} from '@shared/types/baseline-check';
import {
  checkStatus,
  openFindings,
  removalsToApply,
  sameEntitlementId,
} from '@shared/utils/baseline-check';
import { sameSystem } from '@shared/utils/normalize-system-name';
import { AuditService } from '../audit/audit.service';
import { IdentityService } from '../identity/identity.service';
import { UserEventService } from '../identity/user-event.service';
import { Identity, IdentityDocument } from '../identity/schemas/identity.schema';
import { identityNames } from '../leavers/leaver-items';
import {
  BaselineDecision,
  BaselineVerification,
  BaselineVerificationDocument,
} from './schemas/baseline-verification.schema';
import { baselineOverview, type BaselineOverview } from './baseline-verification-overview';

/** A decision made on a list that a later check replaced (409). */
export const FINDINGS_CHANGED =
  'The findings of this identity changed since they were listed. Review them again.';

/** The actor of a verification the check makes by itself (nothing held, or all kept before). */
export const BASELINE_CHECK_ACTOR = 'system:baseline-verification';

const MARKED = { 'accessBaseline.backfilledAt': { $exists: true } };
const NOT_REMOVING = { status: { $ne: 'removing' } };
/** What a gone check deletes: no record a removal holds, and no record of a settled decision. */
const NEITHER_REMOVING_NOR_VERIFIED = { status: { $nin: ['removing', 'verified'] } };
const isDuplicateKey = (err: unknown) =>
  typeof err === 'object' && err !== null && (err as { code?: unknown }).code === 11000;
const toRef = (f: BaselineFinding): FindingRef => ({
  system: f.system,
  type: f.type,
  nativeId: f.nativeId,
});
const verifiedEventId = (identityId: string) => `access-baseline-verified:${identityId}`;
/** One finding named twice: one system, one type, one native id. */
const sameRef = (a: FindingRef, b: FindingRef) =>
  sameSystem(a.system, b.system) && a.type === b.type && sameEntitlementId(a.nativeId, b.nativeId);

type StoredRecord = BaselineVerification & { _id: unknown };

@Injectable()
export class BaselineVerificationStore {
  private readonly logger = new Logger(BaselineVerificationStore.name);

  constructor(
    @InjectModel(BaselineVerification.name)
    private readonly model: Model<BaselineVerificationDocument>,
    @InjectModel(Identity.name) private readonly identityModel: Model<IdentityDocument>,
    private readonly identityService: IdentityService,
    private readonly audit: AuditService,
    private readonly userEvents: UserEventService,
  ) {}

  /** Live identities with a backfilled baseline, `_id` ascending after the cursor: ids only. */
  async listBackfilled(tenantId: string, after: string | null, limit: number): Promise<string[]> {
    if (after !== null && !isValidObjectId(after)) {
      throw new BadRequestException(`Not an identity id: ${after}`);
    }
    return withTenantContext(tenantId, async () => {
      const docs = await this.identityModel
        .find({
          tenantId,
          ...MARKED,
          deletedAt: null,
          ...(after ? { _id: { $gt: new Types.ObjectId(after) } } : {}),
        })
        .sort({ _id: 1 })
        .limit(limit)
        .select('_id')
        .lean()
        .exec();
      return docs.map((d) => String(d._id));
    });
  }

  /**
   * What one check found. `result` is null exactly for a skip or gone plan. gone deletes the
   * record; skip records `skipped` with the reason; check records the findings and what could
   * not be read, keeps what a person kept, and takes its status from checkStatus. `verified`
   * removes the identity's marker. A record in `removing` is left as it is: the answer is
   * `removing`. An identity the tenant does not have, or one without the marker (verified
   * since the pass listed it), is gone; a gone check leaves a verified record in place.
   */
  async recordCheck(
    tenantId: string,
    identityId: string,
    plan: BaselineCheckPlan,
    result: BaselineCheckResult | null,
    runId: string,
  ): Promise<BaselineVerificationStatus | 'gone'> {
    if ((plan.outcome === 'check') !== (result !== null)) {
      throw new Error(
        `A ${plan.outcome} plan is recorded ${plan.outcome === 'check' ? 'with' : 'without'} a ` +
          'check result',
      );
    }
    return withTenantContext(tenantId, async () => {
      const existing = await this.find(tenantId, identityId);
      if (existing?.status === 'removing') return 'removing';
      const identity = await this.markerOf(tenantId, identityId);
      // Without the marker the baseline was verified meanwhile (a settle after this pass read
      // the account): a record now would bring back findings already decided
      if (plan.outcome === 'gone' || !identity?.backfilledAt) {
        await this.model
          .deleteOne({ tenantId, identityId, ...NEITHER_REMOVING_NOR_VERIFIED })
          .exec();
        return 'gone';
      }
      const base = { checkedAt: new Date(), runId, backfilledAt: identity.backfilledAt };
      if (plan.outcome === 'skip') {
        const written = await this.write(tenantId, identityId, {
          $set: { ...base, status: 'skipped', reason: plan.reason, findings: [], unchecked: [] },
          $unset: { verifiedAs: 1 },
        });
        return written ? 'skipped' : 'removing';
      }
      const { findings, unchecked } = result as BaselineCheckResult;
      const kept = existing?.kept ?? [];
      const status = checkStatus(findings, unchecked, kept);
      const verifiedAs: BaselineVerifiedAs | undefined =
        status !== 'verified'
          ? undefined
          : findings.length > openFindings(findings, kept).length
            ? 'kept'
            : 'nothing-held';
      const written = await this.write(tenantId, identityId, {
        $set: { ...base, status, findings, unchecked, ...(verifiedAs ? { verifiedAs } : {}) },
        $unset: { reason: 1, ...(verifiedAs ? {} : { verifiedAs: 1 }) },
      });
      if (!written) return 'removing';
      if (verifiedAs) await this.verify(tenantId, identityId, BASELINE_CHECK_ACTOR, verifiedAs);
      return status;
    });
  }

  /**
   * Claim the record for a decision: `checkedAt` is the check time of the list the admin
   * decided on, and a record a later check replaced since is refused (409, "review them again"),
   * so a finding nobody saw is never kept. Every entry of `remove` must name a stored finding
   * (400 otherwise), every other stored finding is kept. One conditional update moves the record
   * to `removing` with the decision: from `pending-review` checked at `checkedAt`, or, with
   * `takeOverFrom`, from `removing` whose decision has that time. No match: 409, nothing written.
   */
  async claimDecision(
    tenantId: string,
    identityId: string,
    decision: { by: string; at: Date; comment?: string; remove: FindingRef[]; checkedAt: Date },
    takeOverFrom?: Date,
  ): Promise<{ remove: FindingRef[]; keep: FindingRef[] }> {
    return withTenantContext(tenantId, async () => {
      const record = await this.find(tenantId, identityId);
      const conflict = () =>
        new ConflictException(
          'A decision for this identity is being applied, or nothing awaits a decision.',
        );
      const seenOther = (r: StoredRecord) =>
        new Date(r.checkedAt).getTime() !== decision.checkedAt.getTime();
      if (!record) throw conflict();
      if (seenOther(record)) throw new ConflictException(FINDINGS_CHANGED);
      const findings = record.findings ?? [];
      const remove: FindingRef[] = [];
      for (const wanted of decision.remove) {
        const found = removalsToApply([wanted], findings)[0];
        if (!found) {
          throw new BadRequestException(
            `Not a finding of this identity: ${wanted.type} ${wanted.nativeId} in ${wanted.system}`,
          );
        }
        if (!remove.some((r) => sameRef(r, found))) remove.push(toRef(found));
      }
      const keep = findings.map(toRef).filter((f) => !remove.some((r) => sameRef(r, f)));
      const stored: BaselineDecision = {
        by: decision.by,
        at: decision.at,
        ...(decision.comment ? { comment: decision.comment } : {}),
        remove,
        keep,
      };
      const from = takeOverFrom
        ? { status: 'removing', 'decision.at': takeOverFrom }
        : { status: 'pending-review' };
      const claimed = await this.model
        .updateOne(
          { tenantId, identityId, checkedAt: decision.checkedAt, ...from },
          { $set: { status: 'removing', decision: stored } },
        )
        .exec();
      if (claimed.matchedCount === 0) {
        // A check recorded between the read and the update replaced the findings
        const now = await this.find(tenantId, identityId);
        throw now && seenOther(now) ? new ConflictException(FINDINGS_CHANGED) : conflict();
      }
      return { remove, keep };
    });
  }

  /** The decision of a record in `removing`, for a take-over; null for any other record. */
  async openDecision(tenantId: string, identityId: string): Promise<{ at: Date } | null> {
    return withTenantContext(tenantId, async () => {
      const record = await this.find(tenantId, identityId);
      return record?.status === 'removing' && record.decision?.at
        ? { at: new Date(record.decision.at) }
        : null;
    });
  }

  /**
   * One identity's record as the access preview shows it: the status, how many findings await a
   * decision (not kept), and when it was last checked; null without a record.
   */
  async summaryOf(
    tenantId: string,
    identityId: string,
  ): Promise<{ status: BaselineVerificationStatus; findings: number; checkedAt: Date } | null> {
    return withTenantContext(tenantId, async () => {
      const record = await this.find(tenantId, identityId);
      if (!record) return null;
      return {
        status: record.status,
        findings: openFindings(record.findings ?? [], record.kept ?? []).length,
        checkedAt: new Date(record.checkedAt),
      };
    });
  }

  /** A failed start: the record in `removing` with this decision goes back to `pending-review`. */
  async releaseDecision(tenantId: string, identityId: string, at: Date): Promise<void> {
    await withTenantContext(tenantId, () =>
      this.model
        .updateOne(
          { tenantId, identityId, status: 'removing', 'decision.at': at },
          { $set: { status: 'pending-review' }, $unset: { decision: 1 } },
        )
        .exec(),
    );
  }

  /**
   * What a removal did, for the record it claimed (`removing`; any other record is left as it
   * is and its status answered). `lastRemoval` is written and `keep` joins `kept`. Then: a gone
   * plan deletes the record; a skip plan records `skipped`; a failure, or no fresh check (the
   * pipeline guard), returns to `pending-review` with the reason; otherwise the status is
   * checkStatus of the fresh findings without the removed ones, and `verified` removes the
   * identity's marker with `decidedBy` as the actor.
   */
  async settle(
    tenantId: string,
    identityId: string,
    outcome: BaselineRemovalOutcome,
    workflowId: string,
  ): Promise<BaselineVerificationStatus | 'gone'> {
    return withTenantContext(tenantId, async () => {
      const record = await this.find(tenantId, identityId);
      if (!record) return 'gone';
      if (record.status !== 'removing') return record.status;
      const claimed = { tenantId, identityId, status: 'removing' };
      if (outcome.plan?.outcome === 'gone') {
        await this.model.deleteOne(claimed).exec();
        return 'gone';
      }
      const kept = [...(record.kept ?? [])];
      for (const k of outcome.keep) if (!kept.some((r) => sameRef(r, k))) kept.push(k);
      const lastRemoval = {
        at: new Date(),
        workflowId,
        removed: outcome.removed,
        failures: outcome.failures,
      };
      const common = { lastRemoval, kept };
      let status: BaselineVerificationStatus;
      let $set: Record<string, unknown>;
      if (outcome.plan?.outcome === 'skip') {
        status = 'skipped';
        $set = { ...common, status, reason: outcome.plan.reason };
      } else if (outcome.failures.length > 0 || !outcome.fresh) {
        status = 'pending-review';
        const reason = outcome.failures.map((f) => `${f.system}: ${f.reason}`).join('; ');
        $set = {
          ...common,
          status,
          reason: reason || 'The removal ended without a fresh check of the account.',
          ...(outcome.fresh ? this.remaining(outcome) : {}),
        };
      } else {
        const remaining = this.remaining(outcome);
        status = checkStatus(remaining.findings, remaining.unchecked, kept);
        $set = { ...common, ...remaining, status };
      }
      const verifiedAs: BaselineVerifiedAs | undefined =
        status === 'verified' ? (outcome.removed.length > 0 ? 'removed' : 'kept') : undefined;
      if (verifiedAs) $set.verifiedAs = verifiedAs;
      const $unset: Record<string, 1> = { decision: 1 };
      if ($set.reason === undefined) $unset.reason = 1;
      if (!verifiedAs) $unset.verifiedAs = 1;
      const settled = await this.model.updateOne(claimed, { $set, $unset }).exec();
      if (settled.matchedCount === 0)
        return (await this.find(tenantId, identityId))?.status ?? 'gone';
      if (verifiedAs) await this.verify(tenantId, identityId, outcome.decidedBy, verifiedAs);
      return status;
    });
  }

  /** The count of marked identities, counts per status, and a page of records with names. */
  async overview(
    tenantId: string,
    query: { status?: BaselineVerificationStatus; page?: number; limit?: number },
  ): Promise<BaselineOverview> {
    return withTenantContext(tenantId, () =>
      baselineOverview(this.model, this.identityModel, tenantId, {
        status: query.status,
        page: query.page ?? 1,
        limit: query.limit ?? DEFAULT_PAGE_SIZE,
        names: (ids) => identityNames(this.identityModel, tenantId, ids),
      }),
    );
  }

  // --- helpers ---

  private async find(tenantId: string, identityId: string): Promise<StoredRecord | null> {
    return (await this.model
      .findOne({ tenantId, identityId })
      .lean()
      .exec()) as unknown as StoredRecord | null;
  }

  /** The live identity's marker; null when the tenant has no such live identity. */
  private async markerOf(
    tenantId: string,
    identityId: string,
  ): Promise<{ backfilledAt?: Date } | null> {
    if (!isValidObjectId(identityId)) return null;
    const doc = (await this.identityModel
      .findOne({ tenantId, _id: identityId, deletedAt: null })
      .select('accessBaseline.backfilledAt')
      .lean()
      .exec()) as { accessBaseline?: { backfilledAt?: Date } } | null;
    return doc ? { backfilledAt: doc.accessBaseline?.backfilledAt } : null;
  }

  /** Upsert unless the record is in `removing`: false when it is (the insert meets the index). */
  private async write(
    tenantId: string,
    identityId: string,
    update: { $set: Record<string, unknown>; $unset: Record<string, 1> },
  ): Promise<boolean> {
    try {
      await this.model
        .updateOne({ tenantId, identityId, ...NOT_REMOVING }, update, { upsert: true })
        .exec();
      return true;
    } catch (err: unknown) {
      if (isDuplicateKey(err)) return false;
      throw err;
    }
  }

  /** The fresh findings without the removed ones, and what the fresh check could not read. */
  private remaining(outcome: BaselineRemovalOutcome) {
    const fresh = outcome.fresh as BaselineCheckResult;
    return {
      findings: fresh.findings.filter((f) => removalsToApply(outcome.removed, [f]).length === 0),
      unchecked: fresh.unchecked,
    };
  }

  /**
   * Remove the identity's marker, then write the audit and timeline entries from what the
   * identity holds (backfillVerified), keyed by one event id per identity: a retry after a
   * failed entry writes it, and a repeat or a concurrent verification adds none.
   */
  private async verify(
    tenantId: string,
    identityId: string,
    by: string,
    as: BaselineVerifiedAs,
  ): Promise<void> {
    await this.identityService.markAccessBaselineVerified(identityId, by, as);
    const doc = (await this.identityModel
      .findOne({ tenantId, _id: identityId })
      .select('accessBaseline.backfillVerified')
      .lean()
      .exec()) as {
      accessBaseline?: { backfillVerified?: { at: Date; by: string; as: BaselineVerifiedAs } };
    } | null;
    const verified = doc?.accessBaseline?.backfillVerified;
    if (!verified) return;
    const how = {
      'nothing-held': 'the account holds no managed access beyond its profile',
      removed: 'what the account held beyond its profile was removed or kept by a decision',
      kept: 'every finding beyond its profile was kept by a decision',
    }[verified.as];
    const eventId = verifiedEventId(identityId);
    await this.audit.log({
      action: 'ACCESS_BASELINE_VERIFIED',
      actor: verified.by,
      resourceType: 'identity',
      resourceId: identityId,
      resourceName: identityId,
      description: `Access baseline verified: ${how}.`,
      payload: { metadata: { by: verified.by, as: verified.as, at: verified.at } },
      source: 'baseline-verification',
      tenantId,
      eventId,
    });
    try {
      await this.userEvents.recordEvent({
        userId: identityId,
        type: 'WORKFLOW_COMPLETED',
        severity: 'info',
        title: 'Access baseline verified',
        description:
          `The access baseline a migration recorded was checked against the account: ${how}. ` +
          'Access the profile grants and the account lacks is not part of this check.',
        actor: verified.by,
        metadata: { workflow: 'baseline-verification', as: verified.as },
        eventId,
      });
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.warn(
        `Timeline entry of a verified baseline not recorded on ${identityId}: ${message}`,
      );
    }
  }
}
