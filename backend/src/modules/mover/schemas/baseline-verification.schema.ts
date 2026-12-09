import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument } from 'mongoose';
import type {
  BaselineFinding,
  BaselineUnchecked,
  BaselineVerificationStatus,
  BaselineVerifiedAs,
  FindingRef,
} from '@shared/types/baseline-check';

/**
 * The check of one identity's backfilled access baseline (BaselineVerificationStore), one
 * document per tenant and identity. The identity's `accessBaseline.backfilledAt` stays the
 * marker that the baseline needs the check; this record holds the work state.
 *
 * - pending-review: the account holds managed entitlements the current profile does not justify
 *   (`findings`); a policy-admin decides per identity which to remove and which to keep
 * - incomplete: nothing open, but a system or a candidate could not be read (`unchecked`)
 * - skipped: not checked (`reason`): a service or admin account, an inactive identity, a tenant
 *   without an active policy
 * - removing: a decision is being applied (`decision`); a pass leaves the record alone, only the
 *   removal's settle step moves it on
 * - verified: nothing held beyond the profile, or every finding removed or kept (`verifiedAs`);
 *   the identity's marker is gone. Verified covers access beyond the profile only.
 */
export const BASELINE_VERIFICATION_STATUSES: readonly BaselineVerificationStatus[] = [
  'pending-review',
  'incomplete',
  'skipped',
  'removing',
  'verified',
];

/** A decision being applied: who decided, when, and the findings to remove and to keep. */
export interface BaselineDecision {
  by: string;
  at: Date;
  comment?: string;
  remove: FindingRef[];
  keep: FindingRef[];
}

/** What the last removal did. */
export interface BaselineLastRemoval {
  at: Date;
  workflowId: string;
  removed: FindingRef[];
  failures: BaselineUnchecked[];
}

@Schema({ timestamps: true, collection: 'baseline_verifications' })
export class BaselineVerification {
  @Prop({ required: true, index: true })
  tenantId!: string;

  @Prop({ required: true })
  identityId!: string;

  @Prop({ required: true, type: String, enum: BASELINE_VERIFICATION_STATUSES })
  status!: BaselineVerificationStatus;

  /** Why the identity was skipped, or why the last removal left findings open. */
  @Prop()
  reason?: string;

  @Prop({ type: [Object], default: [] })
  findings!: BaselineFinding[];

  @Prop({ type: [Object], default: [] })
  unchecked!: BaselineUnchecked[];

  /** Findings a person decided to keep: they no longer block verification. */
  @Prop({ type: [Object], default: [] })
  kept!: FindingRef[];

  @Prop({ required: true })
  checkedAt!: Date;

  /** The run of the pass that checked it last (Temporal run id). */
  @Prop()
  runId?: string;

  /** The identity's `accessBaseline.backfilledAt` when it was checked. */
  @Prop()
  backfilledAt?: Date;

  @Prop({ type: Object })
  decision?: BaselineDecision;

  @Prop({ type: Object })
  lastRemoval?: BaselineLastRemoval;

  @Prop({ type: String, enum: ['nothing-held', 'removed', 'kept'] })
  verifiedAs?: BaselineVerifiedAs;
}

export type BaselineVerificationDocument = HydratedDocument<BaselineVerification>;
export const BaselineVerificationSchema = SchemaFactory.createForClass(BaselineVerification);

BaselineVerificationSchema.index({ tenantId: 1, identityId: 1 }, { unique: true });
BaselineVerificationSchema.index({ tenantId: 1, status: 1, checkedAt: 1 });
