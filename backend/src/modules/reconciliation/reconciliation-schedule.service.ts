/**
 * The tenant's daily reconciliation schedule: its stored setting (GET and PUT
 * /reconciliation/schedule) and its Temporal schedule, which a save and the worker's start sync.
 * What a tick does is ScheduledReconciliationService. Queries are scoped by the tenant plugin.
 */

import {
  BadRequestException,
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import type { ScheduleClient } from '@temporalio/client';
import {
  getCurrentTenantId,
  withTenantContext,
} from '@infrastructure/multi-tenancy/tenant-context.helper';
import { TemporalClientProvider } from '@infrastructure/temporal/temporal-client.provider';
import {
  readScheduleState,
  syncOptionalSchedule,
  type ScheduleState,
} from '@infrastructure/temporal/schedule-upsert';
import { AuditService } from '../audit/audit.service';
import {
  RECONCILIATION_SCHEDULE_SYNC_TIMEOUT_MS,
  auditedSchedule,
  changedScheduleFields,
  defaultReconciliationSchedule,
  reconciliationScheduleId,
  reconciliationScheduleOptions,
  settingFromStored,
  type ReconciliationScheduleSettings,
} from './reconciliation-schedule';
import type { UpdateReconciliationScheduleDto } from './dtos/reconciliation-schedule.dto';
import {
  ReconciliationSchedule,
  ReconciliationScheduleDocument,
} from './schemas/reconciliation-schedule.schema';

export interface StoredReconciliationSchedule extends ReconciliationScheduleSettings {
  /** False while the tenant runs on the defaults (no stored setting). */
  configured: boolean;
  updatedBy?: string;
  updatedAt?: Date;
}

/** GET /reconciliation/schedule: the setting, and whether Temporal really runs its schedule. */
export interface ReconciliationScheduleView extends StoredReconciliationSchedule {
  schedule: ScheduleState;
}

type Logs = { log(message: string): void; warn(message: string): void };

/** What a sync of a tenant's schedule answered. */
type SyncResult = Awaited<ReturnType<typeof syncOptionalSchedule>>;

/** How often a settle syncs again because the stored setting changed under it. */
const SETTLE_ROUNDS = 3;

@Injectable()
export class ReconciliationScheduleService {
  private readonly logger = new Logger(ReconciliationScheduleService.name);

  constructor(
    @InjectModel(ReconciliationSchedule.name)
    private readonly scheduleModel: Model<ReconciliationScheduleDocument>,
    private readonly audit: AuditService,
    private readonly temporal: TemporalClientProvider,
  ) {}

  /** The current tenant's setting, or the defaults (off) when it stored none. */
  async storedSetting(): Promise<StoredReconciliationSchedule> {
    return (await this.readStored()).setting;
  }

  /** The current tenant's setting with its revision (0 when none is stored). */
  private async readStored(): Promise<{ setting: StoredReconciliationSchedule; revision: number }> {
    const doc = await this.scheduleModel.findOne({}).lean<Record<string, unknown>>().exec();
    if (!doc)
      return { setting: { ...defaultReconciliationSchedule(), configured: false }, revision: 0 };
    const stored = doc;
    const { setting, malformed } = settingFromStored(stored);
    if (malformed.length > 0) {
      this.logger.warn(
        `Stored reconciliation schedule of tenant ${String(stored.tenantId)} has malformed ` +
          `${malformed.join(', ')}: the defaults are used` +
          (malformed.some((field) => field === 'timeOfDay' || field === 'timeZone')
            ? ' and the schedule is off'
            : ''),
      );
    }
    return {
      setting: {
        ...setting,
        configured: true,
        ...(typeof stored.updatedBy === 'string' ? { updatedBy: stored.updatedBy } : {}),
        ...(stored.updatedAt instanceof Date ? { updatedAt: stored.updatedAt } : {}),
      },
      revision: typeof stored.revision === 'number' ? stored.revision : 0,
    };
  }

  /** The current tenant's setting and its schedule's state in Temporal (unknown: not asked). */
  async getSetting(): Promise<ReconciliationScheduleView> {
    const setting = await this.storedSetting();
    return { ...setting, schedule: await this.scheduleState(getCurrentTenantId()) };
  }

  /**
   * Store the current tenant's setting; `actor` is the authenticated user. The Temporal schedule
   * is synced first and the setting stored only when Temporal took it: a spec Temporal refuses
   * (a time zone its server does not know) is a 400, Temporal not connected, failing or past the
   * deadline a 503, and nothing is stored then. After the store the schedule is settled with what
   * is stored then (settleSchedule), since another save may have reached Temporal in between; a
   * failure there is logged and the answer shows the schedule's real state. Off pauses the
   * schedule and keeps it. Audited as CONFIG_CHANGED without the notify address; turning orphan
   * cleanups on is a warning.
   */
  async updateSetting(
    dto: UpdateReconciliationScheduleDto,
    actor: string,
  ): Promise<ReconciliationScheduleView> {
    const tenantId = getCurrentTenantId();
    const schedules = this.schedulesOrUnavailable();
    const before = await this.storedSetting();
    const result = await this.syncSchedule(schedules, tenantId, dto, this.logger).catch(
      (err: unknown) => {
        this.logger.warn(`Reconciliation schedule of ${tenantId} not synced: ${messageOf(err)}`);
        return 'failed' as const;
      },
    );
    if (result === 'invalid') {
      throw new BadRequestException(
        `Temporal refused the schedule: timeZone ${dto.timeZone} with timeOfDay ` +
          `${dto.timeOfDay} is not a time it knows. Choose another time zone name, such as UTC.`,
      );
    }
    if (result === 'failed') {
      throw new ServiceUnavailableException(
        'Temporal did not take the schedule in time; nothing was saved. Try again shortly.',
      );
    }
    await this.scheduleModel
      .findOneAndUpdate(
        {},
        {
          $set: { ...dto, updatedBy: actor },
          $inc: { revision: 1 },
          ...(dto.notifyEmail ? {} : { $unset: { notifyEmail: 1 } }),
        },
        { upsert: true, new: true, runValidators: true, setDefaultsOnInsert: true },
      )
      .exec();
    this.auditChange(tenantId, before, dto, actor);
    await this.settleSchedule(schedules, tenantId, this.logger);
    return this.getSetting();
  }

  /**
   * Write every stored setting's schedule again (the worker, after it started: the action args
   * are encoded under the current key, and a schedule that differs from its setting is repaired).
   * Each tenant is settled in its own context with the setting stored when its turn comes
   * (settleSchedule). A tenant that fails, is refused or throws is logged and the
   * next one tried. One summary line at the end. Never rejects.
   */
  async syncAllTenants(logger: Logs): Promise<{ synced: number; failed: string[] }> {
    const failed: string[] = [];
    let synced = 0;
    try {
      const schedules = this.temporal.getClient().schedule;
      const tenants = await this.scheduleModel
        .find({}, { tenantId: 1 })
        .setOptions({ skipTenantScope: true })
        .lean<Array<Pick<ReconciliationSchedule, 'tenantId'>>>()
        .exec();
      for (const { tenantId } of tenants) {
        const result = await Promise.resolve()
          .then(() =>
            withTenantContext(tenantId, () => this.settleSchedule(schedules, tenantId, logger)),
          )
          .catch((err: unknown) => {
            logger.warn(
              `Reconciliation schedule of tenant ${tenantId} not synced: ${messageOf(err)}`,
            );
            return 'failed' as const;
          });
        if (result === 'failed' || result === 'invalid') failed.push(String(tenantId));
        else synced++;
      }
    } catch (err: unknown) {
      logger.warn(`Reconciliation schedules not synced: ${messageOf(err)}`);
      return { synced, failed };
    }
    logger.log(
      `Reconciliation schedules: ${synced} synced, ${failed.length} failed` +
        (failed.length > 0 ? `: ${failed.join(', ')}` : ''),
    );
    return { synced, failed };
  }

  /**
   * Bring the current tenant's Temporal schedule to its stored setting, and keep it there while
   * other writers race: sync what is stored, read the revision again, and sync again when it
   * changed, at most SETTLE_ROUNDS times. A save and the worker's start both end here.
   *
   * Why it converges: every save stores (revision + 1) and then settles, and every settle reads
   * the revision after its own sync. Take the last store. Its writer syncs that setting after
   * storing. A sync of an older setting that lands in Temporal later finished after that store,
   * so its writer's read of the revision comes after the store too, sees a newer revision and
   * syncs the stored setting again. That covers two saves in any order (A syncs on, B syncs off
   * and stores, A stores: A's settle turns it on again) and the worker's stale read (it read on,
   * a save stored off and paused, the worker's resume lands: its check sees the new revision and
   * pauses). Left open: a process that dies between a sync and its check, a Temporal call that
   * passed its deadline and still lands later, and more than SETTLE_ROUNDS saves in one settle;
   * the worker's next start repairs them, and until then the tick's start guard decides by the
   * stored setting. Never rejects: a failure answers 'failed'.
   */
  private async settleSchedule(
    schedules: ScheduleClient,
    tenantId: string,
    logger: Logs,
  ): Promise<SyncResult> {
    try {
      let read = await this.readStored();
      for (let round = 1; ; round++) {
        const result = await this.syncSchedule(schedules, tenantId, read.setting, logger);
        if (result === 'failed' || result === 'invalid') return result;
        const after = await this.readStored();
        if (after.revision === read.revision) return result;
        if (round === SETTLE_ROUNDS) {
          logger.warn(
            `Reconciliation schedule of tenant ${tenantId} not settled: its setting changed ` +
              `${SETTLE_ROUNDS} times while it was synced`,
          );
          return 'failed';
        }
        read = after;
      }
    } catch (err: unknown) {
      logger.warn(`Reconciliation schedule of tenant ${tenantId} not synced: ${messageOf(err)}`);
      return 'failed';
    }
  }

  /** The one place that talks to Temporal about a tenant's schedule: always with the deadline. */
  private syncSchedule(
    schedules: ScheduleClient,
    tenantId: string,
    setting: Pick<ReconciliationScheduleSettings, 'enabled' | 'timeOfDay' | 'timeZone'>,
    logger: Logs,
  ): Promise<SyncResult> {
    return schedules.withDeadline(Date.now() + RECONCILIATION_SCHEDULE_SYNC_TIMEOUT_MS, () =>
      syncOptionalSchedule(
        schedules,
        reconciliationScheduleOptions(tenantId, setting),
        setting.enabled
          ? { enabled: true }
          : { enabled: false, reason: "the tenant's reconciliation schedule is off" },
        logger,
      ),
    );
  }

  private async scheduleState(tenantId: string): Promise<ScheduleState> {
    let schedules: ScheduleClient;
    try {
      schedules = this.temporal.getClient().schedule;
    } catch {
      return { state: 'unknown' };
    }
    return schedules
      .withDeadline(Date.now() + RECONCILIATION_SCHEDULE_SYNC_TIMEOUT_MS, () =>
        readScheduleState(schedules, reconciliationScheduleId(tenantId)),
      )
      .catch((): ScheduleState => ({ state: 'unknown' }));
  }

  private schedulesOrUnavailable(): ScheduleClient {
    try {
      return this.temporal.getClient().schedule;
    } catch (err: unknown) {
      this.logger.warn(`Reconciliation schedule not saved: ${messageOf(err)}`);
      throw new ServiceUnavailableException(
        'Temporal is not reachable; nothing was saved. Try again shortly.',
      );
    }
  }

  private auditChange(
    tenantId: string,
    before: ReconciliationScheduleSettings,
    after: ReconciliationScheduleSettings,
    actor: string,
  ): void {
    const changedFields = changedScheduleFields(before, after);
    const cleanupsOn = !before.startOrphanCleanups && after.startOrphanCleanups;
    const changed = changedFields.length > 0 ? changedFields.join(', ') : 'nothing';
    this.audit.logFireAndForget({
      action: 'CONFIG_CHANGED',
      severity: cleanupsOn ? 'warning' : 'info',
      actor,
      resourceType: 'reconciliation-schedule',
      resourceId: reconciliationScheduleId(tenantId),
      resourceName: 'Reconciliation schedule',
      description:
        `Reconciliation schedule saved (changed: ${changed})` +
        (cleanupsOn ? '; scheduled runs now start orphan cleanups' : ''),
      payload: {
        before: auditedSchedule(before),
        after: auditedSchedule(after),
        metadata: { changedFields },
      },
      tenantId,
    });
  }
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
