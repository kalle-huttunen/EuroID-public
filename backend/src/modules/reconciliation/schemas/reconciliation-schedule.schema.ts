import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument } from 'mongoose';

/**
 * A tenant's daily reconciliation schedule (one document per tenant). A tenant without one runs
 * on `defaultReconciliationSchedule()`, which is off; see ../reconciliation-schedule.ts for what a
 * scheduled run does and ../docs/ARCHITECTURE.md, Scheduled Runs.
 */
@Schema({ timestamps: true, collection: 'reconciliation_schedules' })
export class ReconciliationSchedule {
  @Prop({ required: true, unique: true, index: true })
  tenantId!: string;

  /** A Temporal schedule starts a run every day at timeOfDay in timeZone. */
  @Prop({ required: true })
  enabled!: boolean;

  /** Scheduled runs start orphan cleanups (disable after the grace period); off: they only record. */
  @Prop({ required: true })
  startOrphanCleanups!: boolean;

  /** HH:mm, 24 hours. */
  @Prop({ required: true })
  timeOfDay!: string;

  /** IANA time zone name. */
  @Prop({ required: true })
  timeZone!: string;

  @Prop({ required: true })
  notifyOnDrift!: boolean;

  /** A user of the tenant the alert mail goes to (EmailRecipientsService). */
  @Prop()
  notifyEmail?: string;

  @Prop({ required: true, min: 0 })
  maxDriftsBeforeAlert!: number;

  @Prop({ required: true, min: 0 })
  criticalDriftAlertThreshold!: number;

  /**
   * Raised by one on every save: a sync of the Temporal schedule reads it again afterwards and
   * syncs once more when another save came in between (ReconciliationScheduleService).
   */
  @Prop()
  revision?: number;

  /** Who last changed the setting (authenticated user). */
  @Prop()
  updatedBy?: string;
}

export type ReconciliationScheduleDocument = HydratedDocument<ReconciliationSchedule>;
export const ReconciliationScheduleSchema = SchemaFactory.createForClass(ReconciliationSchedule);
