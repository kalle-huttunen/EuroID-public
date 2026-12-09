/**
 * A tenant's daily reconciliation schedule: the setting, its defaults and the config of a run it
 * starts, and the Temporal schedule that starts it. Pure: no Nest, no I/O.
 *
 * A scheduled run starts with nobody watching, so its config is fixed here: it detects and
 * reports, never auto-corrects and never deletes (Safety Rule 6: nobody reads an impact analysis
 * before an unattended correction), and it starts orphan cleanups, which disable the account after
 * the grace period, only when the tenant turned on startOrphanCleanups.
 */
import { ScheduleOverlapPolicy, type ScheduleOptions } from '@temporalio/client';
import type { ReconciliationConfig } from '@shared/dtos/distributed-transaction.dto';
import { DEFAULT_PROVISIONING_QUEUE } from '@infrastructure/temporal/task-queue.config';
import { scheduledReconciliationWorkflow } from '../../workflows/scheduled-reconciliation.workflow';
import { TIME_OF_DAY_PATTERN, isTimeZone } from './dtos/reconciliation-schedule.dto';

/** The actor of what a schedule tick does: memo, audit entries. */
export const RECONCILIATION_SCHEDULE_ACTOR = 'system:reconciliation-schedule';

/**
 * The deadline of every Temporal call about one tenant's schedule (a save, a read, the worker's
 * sync): without one a gRPC call can wait forever. Passed, the call fails and counts as 'failed'.
 */
export const RECONCILIATION_SCHEDULE_SYNC_TIMEOUT_MS = 10_000;

export interface ReconciliationScheduleSettings {
  enabled: boolean;
  startOrphanCleanups: boolean;
  /** HH:mm, 24 hours, in timeZone. */
  timeOfDay: string;
  /** IANA time zone name. */
  timeZone: string;
  notifyOnDrift: boolean;
  notifyEmail?: string;
  maxDriftsBeforeAlert: number;
  criticalDriftAlertThreshold: number;
}

/**
 * The setting of a tenant that stored none: off, with orphan cleanups off. 05:00 UTC: 02:00 lies
 * in the skipped hour of every central European zone on the day the clocks go forward, and the
 * usual transition hours end at 04:00 local time; the worker's own nightly schedules run at
 * 02:00, 03:00 and 04:00. The thresholds are those the dashboard's button sends.
 */
export function defaultReconciliationSchedule(): ReconciliationScheduleSettings {
  return {
    enabled: false,
    startOrphanCleanups: false,
    timeOfDay: '05:00',
    timeZone: 'UTC',
    notifyOnDrift: true,
    maxDriftsBeforeAlert: 10,
    criticalDriftAlertThreshold: 5,
  };
}

/**
 * A stored setting as the service uses it, whatever the document holds (it may come from a hand
 * edit or a restore, never from the route): a boolean counts only when it is true, a threshold
 * that is no whole number of at least 0 is the default, and a notify address that is no string
 * is left out. A time of day or time zone that is missing or malformed makes the setting off and
 * is shown as the default, so the tick starts no run and the schedule is paused, never run at a
 * time nobody chose. `malformed` names the fields that were replaced.
 */
export function settingFromStored(stored: Record<string, unknown>): {
  setting: ReconciliationScheduleSettings;
  malformed: string[];
} {
  const defaults = defaultReconciliationSchedule();
  const malformed: string[] = [];
  const valid = <K extends keyof ReconciliationScheduleSettings>(
    field: K,
    ok: (value: unknown) => boolean,
  ): ReconciliationScheduleSettings[K] => {
    if (ok(stored[field])) return stored[field] as ReconciliationScheduleSettings[K];
    malformed.push(field);
    return defaults[field];
  };
  const isCount = (value: unknown) => Number.isInteger(value) && (value as number) >= 0;
  const timeOfDay = valid(
    'timeOfDay',
    (value) => typeof value === 'string' && TIME_OF_DAY_PATTERN.test(value),
  );
  const timeZone = valid('timeZone', (value) => typeof value === 'string' && isTimeZone(value));
  const timeValid = !malformed.includes('timeOfDay') && !malformed.includes('timeZone');
  const notifyEmail = stored.notifyEmail;
  return {
    setting: {
      enabled: stored.enabled === true && timeValid,
      startOrphanCleanups: stored.startOrphanCleanups === true,
      timeOfDay,
      timeZone,
      notifyOnDrift: stored.notifyOnDrift === true,
      ...(typeof notifyEmail === 'string' && notifyEmail ? { notifyEmail } : {}),
      maxDriftsBeforeAlert: valid('maxDriftsBeforeAlert', isCount),
      criticalDriftAlertThreshold: valid('criticalDriftAlertThreshold', isCount),
    },
    malformed,
  };
}

/** Scanned when their connector is installed; Entra ID always (the dashboard button's rule). */
const OPTIONAL_TARGETS = ['ad', 'scim'];

/**
 * The config of a scheduled run: report only (no correction, deletes wait for a person), orphan
 * cleanups as the setting's switch says, the alerts of the setting, every identity of the tenant.
 */
export function scheduledRunConfig(
  tenantId: string,
  setting: ReconciliationScheduleSettings,
  installed: string[],
): ReconciliationConfig {
  return {
    tenantId,
    targetSystems: ['entra-id', ...OPTIONAL_TARGETS.filter((name) => installed.includes(name))],
    autoCorrect: false,
    autoCorrectTypes: [],
    requireApprovalForDeletes: true,
    startOrphanCleanups: setting.startOrphanCleanups === true,
    notifyOnDrift: setting.notifyOnDrift,
    ...(setting.notifyEmail ? { notifyEmail: setting.notifyEmail } : {}),
    maxDriftsBeforeAlert: setting.maxDriftsBeforeAlert,
    criticalDriftAlertThreshold: setting.criticalDriftAlertThreshold,
  };
}

/** The id of the tenant's Temporal schedule; the tenant id pattern is safe in an id. */
export function reconciliationScheduleId(tenantId: string): string {
  return `t-${tenantId}-reconciliation-daily`;
}

/**
 * The tenant's Temporal schedule: every day at timeOfDay in timeZone (Temporal matches the clock
 * time literally: on the day the clocks go forward a time in the skipped hour has no run, on the
 * day they go back a time in the repeated hour fires twice). It starts the starter workflow with
 * the tenant id only: the setting is read when the tick fires, so no address or switch is stored
 * in Temporal. SKIP and a 12 hour catch-up window: at most one missed tick is taken after an
 * outage, and starters never overlap; the daily run's fixed id keeps runs from overlapping.
 */
export function reconciliationScheduleOptions(
  tenantId: string,
  setting: Pick<ReconciliationScheduleSettings, 'timeOfDay' | 'timeZone'>,
): ScheduleOptions {
  const [hour, minute] = setting.timeOfDay.split(':').map((part) => Number(part));
  return {
    scheduleId: reconciliationScheduleId(tenantId),
    spec: { cronExpressions: [`${minute} ${hour} * * *`], timezone: setting.timeZone },
    policies: { overlap: ScheduleOverlapPolicy.SKIP, catchupWindow: '12 hours' },
    action: {
      type: 'startWorkflow',
      workflowType: scheduledReconciliationWorkflow,
      workflowId: `t-${tenantId}-scheduled-recon`,
      args: [{ tenantId }],
      taskQueue: DEFAULT_PROVISIONING_QUEUE,
      searchAttributes: { TenantId: [tenantId] },
      memo: {
        triggeredBy: RECONCILIATION_SCHEDULE_ACTOR,
        targetDescription: 'Scheduled reconciliation start',
      },
      workflowExecutionTimeout: '15 minutes',
    },
  };
}

const SETTING_FIELDS: (keyof ReconciliationScheduleSettings)[] = [
  'enabled',
  'startOrphanCleanups',
  'timeOfDay',
  'timeZone',
  'notifyOnDrift',
  'notifyEmail',
  'maxDriftsBeforeAlert',
  'criticalDriftAlertThreshold',
];

/** The fields a save changes, in the setting's order. */
export function changedScheduleFields(
  before: ReconciliationScheduleSettings,
  after: ReconciliationScheduleSettings,
): string[] {
  return SETTING_FIELDS.filter((field) => before[field] !== after[field]);
}

/** The setting as an audit entry holds it: whether a notify address is set, never the address. */
export function auditedSchedule(setting: ReconciliationScheduleSettings): Record<string, unknown> {
  const { notifyEmail, ...rest } = setting;
  return { ...pickSettings(rest), notifyEmailSet: !!notifyEmail };
}

function pickSettings(source: Partial<ReconciliationScheduleSettings>): Record<string, unknown> {
  return Object.fromEntries(
    SETTING_FIELDS.filter((field) => field !== 'notifyEmail').map((field) => [
      field,
      source[field],
    ]),
  );
}
