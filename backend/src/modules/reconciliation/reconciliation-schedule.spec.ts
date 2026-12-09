/**
 * The tenant's reconciliation schedule setting and the config of a run it starts.
 *
 * A scheduled run starts with nobody watching, so it detects and reports: it never corrects,
 * never deletes, and starts no orphan cleanup (which disables the account after the grace
 * period) unless the tenant turned on the second switch.
 */
import { DriftType } from '@shared/dtos/distributed-transaction.dto';
import { ScheduleOverlapPolicy } from '@temporalio/client';
import { DEFAULT_PROVISIONING_QUEUE } from '@infrastructure/temporal/task-queue.config';
import * as workflows from '../../workflows';
import { scheduledReconciliationWorkflow } from '../../workflows/scheduled-reconciliation.workflow';
import {
  RECONCILIATION_SCHEDULE_ACTOR,
  defaultReconciliationSchedule,
  reconciliationScheduleId,
  reconciliationScheduleOptions,
  scheduledRunConfig,
  type ReconciliationScheduleSettings,
} from './reconciliation-schedule';
import { UpdateReconciliationScheduleSchema, isTimeZone } from './dtos/reconciliation-schedule.dto';

const setting = (
  fields: Partial<ReconciliationScheduleSettings> = {},
): ReconciliationScheduleSettings => ({
  ...defaultReconciliationSchedule(),
  enabled: true,
  notifyEmail: 'admin@acme.example',
  maxDriftsBeforeAlert: 25,
  criticalDriftAlertThreshold: 3,
  ...fields,
});

describe('reconciliation schedule setting', () => {
  // 05:00: 02:00 lies in the skipped hour of every central European zone on the day the clocks
  // go forward, and the usual transition hours end at 04:00 local time. 05:00 UTC also keeps
  // clear of the worker's own nightly schedules at 02:00, 03:00 and 04:00 (worker.ts)
  it('the defaults are off, 05:00 UTC, with orphan cleanups off', () => {
    expect(defaultReconciliationSchedule()).toEqual({
      enabled: false,
      startOrphanCleanups: false,
      timeOfDay: '05:00',
      timeZone: 'UTC',
      notifyOnDrift: true,
      maxDriftsBeforeAlert: 10,
      criticalDriftAlertThreshold: 5,
    });
  });
});

describe('scheduledRunConfig', () => {
  it('a scheduled run reports only', () => {
    const config = scheduledRunConfig('acme', setting(), []);

    expect(config).toMatchObject({
      tenantId: 'acme',
      autoCorrect: false,
      autoCorrectTypes: [],
      requireApprovalForDeletes: true,
      notifyOnDrift: true,
      notifyEmail: 'admin@acme.example',
      maxDriftsBeforeAlert: 25,
      criticalDriftAlertThreshold: 3,
    });
    // Neither the schedule fields nor a scan scope reach the run
    expect(config).not.toHaveProperty('cronSchedule');
    expect(config).not.toHaveProperty('enabled');
    expect(config).not.toHaveProperty('includedDepartments');
    expect(config).not.toHaveProperty('excludedUsers');
  });

  it('never corrects, whatever the setting object carries', () => {
    const tampered = {
      ...setting(),
      autoCorrect: true,
      autoCorrectTypes: [DriftType.FIELD_MISMATCH],
      requireApprovalForDeletes: false,
    } as unknown as ReconciliationScheduleSettings;

    expect(scheduledRunConfig('acme', tampered, [])).toMatchObject({
      autoCorrect: false,
      autoCorrectTypes: [],
      requireApprovalForDeletes: true,
    });
  });

  it('a scheduled run starts no orphan cleanup unless the setting says so', () => {
    expect(
      scheduledRunConfig('acme', defaultReconciliationSchedule(), []).startOrphanCleanups,
    ).toBe(false);
    expect(scheduledRunConfig('acme', setting(), []).startOrphanCleanups).toBe(false);
    expect(
      scheduledRunConfig('acme', setting({ startOrphanCleanups: true }), []).startOrphanCleanups,
    ).toBe(true);
  });

  it('scans Entra ID always, AD and SCIM only when installed', () => {
    expect(scheduledRunConfig('acme', setting(), ['ad', 'okta']).targetSystems).toEqual([
      'entra-id',
      'ad',
    ]);
    expect(scheduledRunConfig('acme', setting(), ['scim', 'ad']).targetSystems).toEqual([
      'entra-id',
      'ad',
      'scim',
    ]);
    expect(scheduledRunConfig('acme', setting(), []).targetSystems).toEqual(['entra-id']);
  });

  it('sends no notify address the setting does not have', () => {
    const config = scheduledRunConfig('acme', setting({ notifyEmail: undefined }), []);

    expect(config).not.toHaveProperty('notifyEmail');
  });
});

describe('reconciliationScheduleOptions', () => {
  const options = () =>
    reconciliationScheduleOptions(
      'acme',
      setting({ timeOfDay: '05:30', timeZone: 'Europe/Helsinki' }),
    );

  it("builds a daily cron in the tenant's time zone, overlap SKIP and a 12 hour catch-up window", () => {
    const built = options();

    expect(built.scheduleId).toBe('t-acme-reconciliation-daily');
    expect(reconciliationScheduleId('acme')).toBe('t-acme-reconciliation-daily');
    expect(built.spec).toEqual({ cronExpressions: ['30 5 * * *'], timezone: 'Europe/Helsinki' });
    expect(built.policies).toEqual({
      overlap: ScheduleOverlapPolicy.SKIP,
      catchupWindow: '12 hours',
    });
    expect(built.action).toMatchObject({
      type: 'startWorkflow',
      workflowType: scheduledReconciliationWorkflow,
      workflowId: 't-acme-scheduled-recon',
      taskQueue: DEFAULT_PROVISIONING_QUEUE,
      searchAttributes: { TenantId: ['acme'] },
      memo: { triggeredBy: RECONCILIATION_SCHEDULE_ACTOR },
      workflowExecutionTimeout: '15 minutes',
    });
    // 00:05 is minute 5 of hour 0, with no leading zero in the cron
    expect(
      reconciliationScheduleOptions('acme', setting({ timeOfDay: '00:05' })).spec.cronExpressions,
    ).toEqual(['5 0 * * *']);
  });

  // The setting is read when the tick fires: no address or switch is stored in Temporal
  it("the schedule's args carry the tenant id only", () => {
    const action = options().action as { args: unknown[] };

    expect(action.args).toEqual([{ tenantId: 'acme' }]);
  });

  // A schedule starts its workflow by type name; the worker runs only what its bundle exports
  it('the workflow the schedule starts is exported from workflows/index.ts under its type name', () => {
    const { workflowType } = options().action as { workflowType: { name: string } };

    expect((workflows as Record<string, unknown>)[workflowType.name]).toBe(workflowType);
  });
});

describe('UpdateReconciliationScheduleSchema', () => {
  const body = {
    enabled: true,
    startOrphanCleanups: false,
    timeOfDay: '05:30',
    timeZone: 'Europe/Helsinki',
    notifyOnDrift: true,
    notifyEmail: 'admin@acme.example',
    maxDriftsBeforeAlert: 10,
    criticalDriftAlertThreshold: 5,
  };
  const { startOrphanCleanups: _switch, ...withoutSwitch } = body;

  it.each([
    ['a time of 24:00', { ...body, timeOfDay: '24:00' }, 'timeOfDay'],
    ['a time without its leading zero', { ...body, timeOfDay: '2:00' }, 'timeOfDay'],
    ['a name that is no time zone', { ...body, timeZone: 'Mars/Olympus' }, 'timeZone'],
    ['an offset in place of a zone', { ...body, timeZone: '+02:00' }, 'timeZone'],
    ['an empty zone', { ...body, timeZone: '' }, 'timeZone'],
    ['a cronSchedule', { ...body, cronSchedule: '* * * * *' }, 'cronSchedule'],
    ['autoCorrect', { ...body, autoCorrect: true }, 'autoCorrect'],
    ['a body without startOrphanCleanups', withoutSwitch, 'startOrphanCleanups'],
  ])(
    'refuses a time that is not HH:mm, a name that is no time zone and unknown keys: %s',
    (_label, candidate, field) => {
      const result = UpdateReconciliationScheduleSchema.safeParse(candidate);

      expect(result.success).toBe(false);
      expect(JSON.stringify(result.success ? null : result.error.issues)).toContain(field);
    },
  );

  it('accepts Europe/Helsinki and UTC', () => {
    expect(UpdateReconciliationScheduleSchema.parse(body)).toEqual(body);
    expect(UpdateReconciliationScheduleSchema.parse({ ...body, timeZone: 'UTC' }).timeZone).toBe(
      'UTC',
    );
    expect(isTimeZone('Europe/Helsinki')).toBe(true);
    expect(isTimeZone('Mars/Olympus')).toBe(false);
  });
});
