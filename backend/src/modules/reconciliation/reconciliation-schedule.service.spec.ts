/**
 * ReconciliationScheduleService and ScheduledReconciliationService, with a fake Temporal schedule
 * client and a fake model.
 *
 * Saving: the Temporal schedule is synced first and the setting stored only when Temporal took
 * it; a spec Temporal refuses is a 400, Temporal down or slow a 503. The worker's sync of every
 * tenant has a deadline per tenant and never stops at one that fails.
 *
 * The tick (ScheduledReconciliationService.startScheduledRun) carries only the
 * tenant id. The start guard decides by what is true when it fires: a suspended or deprovisioned
 * tenant gets no run, a setting that is off gets none (a schedule unpaused or triggered by hand in
 * Temporal), and an open run of the tenant is left alone. A run that starts reports only, and
 * starts orphan cleanups only when the setting says so.
 */
import { WorkflowExecutionAlreadyStartedError } from '@temporalio/common';
import type { Model } from 'mongoose';
import type { AuditService } from '../audit/audit.service';
import type { ConnectorConfigService } from '../connectors/connector-config.service';
import type { TenantStatusService } from '@infrastructure/multi-tenancy/tenant-status.service';
import type { ReconciliationService } from './reconciliation.service';
import { ReconciliationScheduleService } from './reconciliation-schedule.service';
import { ScheduledReconciliationService } from './scheduled-reconciliation.service';
import { RECONCILIATION_SCHEDULE_ACTOR } from './reconciliation-schedule';
import type { ReconciliationScheduleDocument } from './schemas/reconciliation-schedule.schema';
import { BadRequestException, ServiceUnavailableException } from '@nestjs/common';
import {
  ScheduleAlreadyRunning,
  ScheduleNotFoundError,
  type ScheduleOptions,
} from '@temporalio/client';
import type { TemporalClientProvider } from '@infrastructure/temporal/temporal-client.provider';
import {
  getCurrentTenantId,
  withTenantContext,
} from '@infrastructure/multi-tenancy/tenant-context.helper';
import { RECONCILIATION_SCHEDULE_SYNC_TIMEOUT_MS } from './reconciliation-schedule';

const TENANT = 'acme';

const STORED = {
  tenantId: TENANT,
  enabled: true,
  startOrphanCleanups: false,
  timeOfDay: '05:30',
  timeZone: 'Europe/Helsinki',
  notifyOnDrift: true,
  notifyEmail: 'admin@acme.example',
  maxDriftsBeforeAlert: 20,
  criticalDriftAlertThreshold: 4,
  updatedBy: 'admin@acme.example',
  updatedAt: new Date('2026-11-30T10:00:00Z'),
};

interface FakeSchedule {
  spec: unknown;
  action: unknown;
  paused: boolean;
  note?: string;
}

/** A Temporal schedule client that keeps its schedules in a map, as schedule-upsert.spec.ts. */
function fakeSchedules() {
  const stored = new Map<string, FakeSchedule>();
  const deadlines: number[] = [];
  const client = {
    create: jest.fn(async (options: ScheduleOptions) => {
      if (stored.has(options.scheduleId)) {
        throw new ScheduleAlreadyRunning(
          'Schedule already exists and is running',
          options.scheduleId,
        );
      }
      stored.set(options.scheduleId, { spec: options.spec, action: options.action, paused: false });
    }),
    getHandle: jest.fn((scheduleId: string) => {
      const found = () => {
        const schedule = stored.get(scheduleId);
        if (!schedule) throw new ScheduleNotFoundError('Schedule not found', scheduleId);
        return schedule;
      };
      return {
        update: jest.fn(async (fn: (previous: unknown) => FakeUpdate) => {
          const schedule = found();
          const next = fn({
            spec: schedule.spec,
            action: schedule.action,
            state: { paused: schedule.paused, note: schedule.note },
          });
          Object.assign(schedule, { spec: next.spec, action: next.action });
          if (next.state) Object.assign(schedule, next.state);
        }),
        describe: jest.fn(async () => {
          const schedule = found();
          return {
            state: { paused: schedule.paused, note: schedule.note },
            info: { nextActionTimes: [new Date('2026-12-01T03:30:00Z')] },
          };
        }),
        pause: jest.fn(async (note: string) => {
          Object.assign(found(), { paused: true, note });
        }),
        delete: jest.fn(async () => {
          stored.delete(scheduleId);
        }),
      };
    }),
    withDeadline: jest.fn(async (deadline: number | Date, fn: () => Promise<unknown>) => {
      deadlines.push(Number(deadline));
      return fn();
    }),
  };
  return { client, stored, deadlines };
}

interface FakeUpdate {
  spec: unknown;
  action: unknown;
  state?: { paused: boolean; note?: string };
}

/** The tenant whose document a query reads: the context's, as the tenant plugin scopes it. */
function tenantInScope(): string {
  try {
    return getCurrentTenantId();
  } catch {
    return TENANT;
  }
}

function setup(stored: Record<string, unknown> | null = STORED) {
  /** Every tenant's stored setting, by tenant id. */
  const docs = new Map<string, Record<string, unknown>>();
  if (stored) docs.set(String(stored.tenantId ?? TENANT), stored);
  const model = {
    findOne: jest.fn(() => ({
      lean: () => ({ exec: async () => docs.get(tenantInScope()) ?? null }),
    })),
    findOneAndUpdate: jest.fn((_filter: unknown, update: Record<string, unknown>) => ({
      exec: async () => {
        const tenantId = tenantInScope();
        const set = update.$set as Record<string, unknown>;
        const unset = (update.$unset ?? {}) as Record<string, unknown>;
        const inc = (update.$inc ?? {}) as Record<string, number>;
        const next: Record<string, unknown> = { ...(docs.get(tenantId) ?? { tenantId }), ...set };
        for (const key of Object.keys(unset)) delete next[key];
        for (const [key, by] of Object.entries(inc)) next[key] = Number(next[key] ?? 0) + by;
        docs.set(tenantId, { ...next, updatedAt: new Date() });
        return docs.get(tenantId);
      },
    })),
    find: jest.fn(() => ({
      setOptions: jest.fn(() => ({ lean: () => ({ exec: async () => [...docs.values()] }) })),
    })),
  };
  const audit = { logFireAndForget: jest.fn(), log: jest.fn().mockResolvedValue({}) };
  const reconciliation = {
    startDailyReconciliation: jest.fn().mockResolvedValue(`t-${TENANT}-daily-recon`),
  };
  const connectorConfig = { listInstalledNames: jest.fn().mockResolvedValue(['ad', 'okta']) };
  const tenantStatus = { isActive: jest.fn().mockResolvedValue(true) };
  const temporal = fakeSchedules();
  const provider = {
    getClient: jest.fn(() => ({ schedule: temporal.client })),
  };
  const service = new ReconciliationScheduleService(
    model as unknown as Model<ReconciliationScheduleDocument>,
    audit as unknown as AuditService,
    provider as unknown as TemporalClientProvider,
  );
  const scheduled = new ScheduledReconciliationService(
    service,
    audit as unknown as AuditService,
    reconciliation as unknown as ReconciliationService,
    connectorConfig as unknown as ConnectorConfigService,
    tenantStatus as unknown as TenantStatusService,
  );
  const setStored = (next: Record<string, unknown> | null) => {
    if (next) docs.set(TENANT, next);
    else docs.delete(TENANT);
  };
  const setAll = (next: Array<Record<string, unknown>>) => {
    docs.clear();
    for (const one of next) docs.set(String(one.tenantId), one);
  };
  const current = () => docs.get(TENANT) ?? null;
  return {
    service,
    scheduled,
    model,
    audit,
    reconciliation,
    connectorConfig,
    tenantStatus,
    setStored,
    setAll,
    current,
    docs,
    temporal,
    provider,
  };
}

describe('storedSetting', () => {
  it('answers the defaults, off and not configured, for a tenant without a stored setting', async () => {
    const { service } = setup(null);

    await expect(service.storedSetting()).resolves.toEqual({
      enabled: false,
      startOrphanCleanups: false,
      timeOfDay: '05:00',
      timeZone: 'UTC',
      notifyOnDrift: true,
      maxDriftsBeforeAlert: 10,
      criticalDriftAlertThreshold: 5,
      configured: false,
    });
  });

  it('answers the stored setting with who changed it last', async () => {
    const { service } = setup();

    const { tenantId: _tenant, ...fields } = STORED;
    await expect(service.storedSetting()).resolves.toEqual({ ...fields, configured: true });
  });
});

/** What a policy-admin saves on the Schedule tab. */
const BODY = {
  enabled: true,
  startOrphanCleanups: false,
  timeOfDay: '05:30',
  timeZone: 'Europe/Helsinki',
  notifyOnDrift: true,
  notifyEmail: 'admin@acme.example',
  maxDriftsBeforeAlert: 20,
  criticalDriftAlertThreshold: 4,
};
const SCHEDULE_ID = `t-${TENANT}-reconciliation-daily`;
const ADMIN = 'policy@acme.example';
const inTenant = <T>(fn: () => Promise<T>) => Promise.resolve(withTenantContext(TENANT, fn));
const logger = () => ({ log: jest.fn(), warn: jest.fn() });
/** Lets pending promises run until `done` holds (at most 100 turns). */
async function until(done: () => boolean): Promise<void> {
  for (let turn = 0; turn < 100 && !done(); turn++) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  if (!done()) throw new Error('condition not reached');
}

describe('getSetting and updateSetting', () => {
  it("enabling creates the tenant's schedule, stores the setting and audits CONFIG_CHANGED with the admin as actor", async () => {
    const { service, temporal, current, audit } = setup(null);

    const view = await inTenant(() => service.updateSetting(BODY, ADMIN));

    const schedule = temporal.stored.get(SCHEDULE_ID);
    expect(schedule?.spec).toEqual({
      cronExpressions: ['30 5 * * *'],
      timezone: 'Europe/Helsinki',
    });
    expect(schedule?.paused).toBe(false);
    expect(current()).toMatchObject({ ...BODY, updatedBy: ADMIN });
    expect(view).toMatchObject({ ...BODY, configured: true, updatedBy: ADMIN });
    expect(view.schedule).toEqual({ state: 'active', nextRunAt: '2026-12-01T03:30:00.000Z' });
    expect(audit.logFireAndForget).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'CONFIG_CHANGED',
        severity: 'info',
        actor: ADMIN,
        resourceType: 'reconciliation-schedule',
        resourceId: SCHEDULE_ID,
        tenantId: TENANT,
      }),
    );
  });

  it("a changed time or zone updates the schedule's spec", async () => {
    const { service, temporal } = setup(null);
    await inTenant(() => service.updateSetting(BODY, ADMIN));

    await inTenant(() =>
      service.updateSetting({ ...BODY, timeOfDay: '06:15', timeZone: 'UTC' }, ADMIN),
    );

    expect(temporal.stored.get(SCHEDULE_ID)?.spec).toEqual({
      cronExpressions: ['15 6 * * *'],
      timezone: 'UTC',
    });
    // Each save syncs before its store and settles after it
    expect(temporal.client.create).toHaveBeenCalledTimes(4);
  });

  it('disabling pauses the schedule and keeps it', async () => {
    const { service, temporal, current } = setup(null);
    await inTenant(() => service.updateSetting(BODY, ADMIN));

    const view = await inTenant(() => service.updateSetting({ ...BODY, enabled: false }, ADMIN));

    const schedule = temporal.stored.get(SCHEDULE_ID);
    expect(schedule?.paused).toBe(true);
    expect(schedule?.note).toMatch(/^Paused by the EuroID worker: /);
    expect(current()).toMatchObject({ enabled: false });
    expect(view.schedule.state).toBe('paused');
    for (const result of temporal.client.getHandle.mock.results) {
      expect(result.value.delete).not.toHaveBeenCalled();
    }

    // Turned on again: the pause it made ends
    await inTenant(() => service.updateSetting(BODY, ADMIN));
    expect(temporal.stored.get(SCHEDULE_ID)?.paused).toBe(false);
  });

  it('disabling for a tenant that never had a schedule creates none', async () => {
    const { service, temporal, current } = setup(null);

    const view = await inTenant(() => service.updateSetting({ ...BODY, enabled: false }, ADMIN));

    expect(temporal.client.create).not.toHaveBeenCalled();
    expect(temporal.stored.size).toBe(0);
    expect(current()).toMatchObject({ enabled: false });
    expect(view.schedule).toEqual({ state: 'absent' });
  });

  it('answers 400 and stores nothing when Temporal refuses the time zone', async () => {
    const { service, temporal, model, audit } = setup(null);
    temporal.client.create.mockRejectedValueOnce(new TypeError('Invalid schedule spec'));

    const saving = inTenant(() => service.updateSetting(BODY, ADMIN));

    await expect(saving).rejects.toBeInstanceOf(BadRequestException);
    await expect(saving).rejects.toThrow(/timeZone.*Europe\/Helsinki|Europe\/Helsinki.*timeZone/);
    await expect(saving).rejects.toThrow(/timeOfDay/);
    expect(model.findOneAndUpdate).not.toHaveBeenCalled();
    expect(audit.logFireAndForget).not.toHaveBeenCalled();
  });

  it('answers 503 and stores nothing when Temporal fails', async () => {
    const { service, temporal, model } = setup(null);
    temporal.client.create.mockRejectedValueOnce(new Error('14 UNAVAILABLE: connection refused'));

    await expect(inTenant(() => service.updateSetting(BODY, ADMIN))).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );
    expect(model.findOneAndUpdate).not.toHaveBeenCalled();
  });

  it('answers 503 and stores nothing when Temporal is not connected', async () => {
    const { service, provider, model } = setup(null);
    provider.getClient.mockImplementation(() => {
      throw new Error('Temporal is not connected');
    });

    await expect(inTenant(() => service.updateSetting(BODY, ADMIN))).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );
    await expect(
      inTenant(() => service.updateSetting({ ...BODY, enabled: false }, ADMIN)),
    ).rejects.toBeInstanceOf(ServiceUnavailableException);
    expect(model.findOneAndUpdate).not.toHaveBeenCalled();
  });

  it('gives the sync a deadline', async () => {
    const { service, temporal } = setup(null);
    const before = Date.now();

    await inTenant(() => service.updateSetting(BODY, ADMIN));

    expect(temporal.deadlines.length).toBeGreaterThan(0);
    for (const deadline of temporal.deadlines) {
      expect(deadline).toBeGreaterThanOrEqual(before + RECONCILIATION_SCHEDULE_SYNC_TIMEOUT_MS);
      expect(deadline).toBeLessThanOrEqual(Date.now() + RECONCILIATION_SCHEDULE_SYNC_TIMEOUT_MS);
    }
    // Every Temporal call ran inside it
    expect(temporal.client.withDeadline).toHaveBeenCalled();
  });

  it('the audit entry names the changed fields and never the notify address', async () => {
    const { service, audit } = setup();

    await inTenant(() =>
      service.updateSetting(
        { ...BODY, timeOfDay: '06:00', notifyEmail: 'other@acme.example' },
        ADMIN,
      ),
    );

    const [entry] = audit.logFireAndForget.mock.calls[0];
    expect(entry.payload.metadata.changedFields).toEqual(['timeOfDay', 'notifyEmail']);
    expect(entry.description).toContain('timeOfDay');
    expect(entry.payload.before).toMatchObject({ timeOfDay: '05:30', notifyEmailSet: true });
    expect(entry.payload.after).toMatchObject({ timeOfDay: '06:00', notifyEmailSet: true });
    expect(JSON.stringify(entry)).not.toContain('other@acme.example');
    expect(JSON.stringify(entry.payload)).not.toContain('admin@acme.example');
  });

  it('turning orphan cleanups on is audited as a warning that says so', async () => {
    const { service, audit } = setup();

    await inTenant(() => service.updateSetting({ ...BODY, startOrphanCleanups: true }, ADMIN));

    expect(audit.logFireAndForget).toHaveBeenCalledWith(
      expect.objectContaining({
        severity: 'warning',
        description: expect.stringContaining('scheduled runs now start orphan cleanups'),
      }),
    );
  });

  it('removes a notify address the admin cleared', async () => {
    const { service, current } = setup();
    const { notifyEmail: _address, ...withoutAddress } = BODY;

    const view = await inTenant(() => service.updateSetting(withoutAddress, ADMIN));

    expect(current()).not.toHaveProperty('notifyEmail');
    expect(view).not.toHaveProperty('notifyEmail');
  });

  it('two saves at once leave the schedule as the setting stored last says', async () => {
    const { service, temporal, model, current } = setup(null);
    // Save A (on) syncs Temporal and is held before its store; save B (off) syncs and stores
    // meanwhile; then A stores. Synced, then stored without a check, A ended paused and enabled.
    let releaseA!: () => void;
    const held = new Promise<void>((resolve) => (releaseA = resolve));
    const store = model.findOneAndUpdate.getMockImplementation()!;
    model.findOneAndUpdate.mockImplementationOnce((filter: unknown, update) => ({
      exec: async () => {
        await held;
        return store(filter, update).exec();
      },
    }));

    const savingA = inTenant(() => service.updateSetting(BODY, ADMIN));
    await until(() => model.findOneAndUpdate.mock.calls.length === 1);
    await inTenant(() => service.updateSetting({ ...BODY, enabled: false }, 'other@acme.example'));
    releaseA();
    const view = await savingA;

    expect(current()).toMatchObject({ enabled: true });
    expect(temporal.stored.get(SCHEDULE_ID)?.paused).toBe(false);
    expect(view.schedule.state).toBe('active');
  });

  it('the save stored first syncs again when a later save changed the setting under its sync', async () => {
    const { service, temporal, model, current } = setup(null);
    // Save B (off) stores and reads its own setting back; save A (on) stores after that read and
    // before B's sync of it lands, so B's pause is the last word in Temporal unless B checks
    let bSettling = false;
    const sync = temporal.client.withDeadline.getMockImplementation()!;
    temporal.client.withDeadline.mockImplementation(
      async (deadline: number | Date, fn: () => Promise<unknown>) => {
        if (bSettling) {
          bSettling = false;
          await inTenant(() => service.updateSetting(BODY, ADMIN));
        }
        return sync(deadline, fn);
      },
    );
    model.findOneAndUpdate.mockImplementationOnce(
      (filter: unknown, update: Record<string, unknown>) => {
        bSettling = true;
        return model.findOneAndUpdate.getMockImplementation()!(filter, update);
      },
    );

    await inTenant(() => service.updateSetting({ ...BODY, enabled: false }, 'other@acme.example'));

    expect(current()).toMatchObject({ enabled: true });
    expect(temporal.stored.get(SCHEDULE_ID)?.paused).toBe(false);
  });

  it("reports the schedule's state from Temporal next to the setting", async () => {
    const { service, temporal, provider } = setup();
    temporal.stored.set(SCHEDULE_ID, {
      spec: {},
      action: {},
      paused: true,
      note: 'paused by an operator',
    });

    const paused = await inTenant(() => service.getSetting());

    const { tenantId: _tenant, ...fields } = STORED;
    expect(paused).toEqual({
      ...fields,
      configured: true,
      schedule: { state: 'paused', note: 'paused by an operator' },
    });

    temporal.stored.delete(SCHEDULE_ID);
    expect((await inTenant(() => service.getSetting())).schedule).toEqual({ state: 'absent' });

    provider.getClient.mockImplementation(() => {
      throw new Error('Temporal is not connected');
    });
    expect((await inTenant(() => service.getSetting())).schedule).toEqual({ state: 'unknown' });
  });
});

/**
 * Stored documents nobody wrote through the route (a hand edit, a restore): a boolean counts only
 * when it is true, and a time or zone that is missing or malformed means no run and no schedule.
 */
const MALFORMED: Array<[string, Record<string, unknown>]> = [
  ['enabled as the string "true"', { enabled: 'true' }],
  ['enabled null', { enabled: null }],
  ['enabled missing', { enabled: undefined }],
  ['timeOfDay missing', { timeOfDay: undefined }],
  ['timeOfDay null', { timeOfDay: null }],
  ['timeOfDay malformed', { timeOfDay: '5 am' }],
  ['timeOfDay a number', { timeOfDay: 530 }],
  ['timeZone missing', { timeZone: undefined }],
  ['timeZone unknown', { timeZone: 'Mars/Olympus' }],
  ['timeZone a number', { timeZone: 2 }],
];
const storedWith = (fields: Record<string, unknown>) => {
  const doc: Record<string, unknown> = { ...STORED, ...fields };
  for (const [key, value] of Object.entries(fields)) if (value === undefined) delete doc[key];
  return doc;
};

describe('a stored setting with wrong types or missing fields', () => {
  it.each(MALFORMED)('%s: the route shows it off', async (_case, fields) => {
    const { service } = setup(storedWith(fields));

    const view = await inTenant(() => service.getSetting());

    expect(view.enabled).toBe(false);
    expect(view.timeOfDay).toMatch(/^([01]\d|2[0-3]):[0-5]\d$/);
    expect(typeof view.timeZone).toBe('string');
  });

  it.each(MALFORMED)('%s: the tick starts no run', async (_case, fields) => {
    const { scheduled, reconciliation } = setup(storedWith(fields));

    await expect(scheduled.startScheduledRun(TENANT)).resolves.toEqual({
      outcome: 'skipped',
      reason: 'schedule-disabled',
    });
    expect(reconciliation.startDailyReconciliation).not.toHaveBeenCalled();
  });

  it.each(MALFORMED)(
    "%s: the worker pauses the tenant's schedule, creates none, and goes on",
    async (_case, fields) => {
      const { service, temporal, setAll } = setup();
      temporal.stored.set(SCHEDULE_ID, { spec: {}, action: {}, paused: false });
      setAll([storedWith(fields), { ...STORED, tenantId: 'beta' }]);

      const result = await service.syncAllTenants(logger());

      expect(result).toEqual({ synced: 2, failed: [] });
      expect(temporal.stored.get(SCHEDULE_ID)?.paused).toBe(true);
      expect(temporal.client.create).not.toHaveBeenCalledWith(
        expect.objectContaining({ scheduleId: SCHEDULE_ID }),
      );
      expect(temporal.stored.has('t-beta-reconciliation-daily')).toBe(true);
    },
  );

  it('reads every other boolean as true only when it is true, and a malformed threshold as the default', async () => {
    const { service, scheduled, reconciliation } = setup(
      storedWith({
        startOrphanCleanups: 'true',
        notifyOnDrift: 1,
        maxDriftsBeforeAlert: '20',
        criticalDriftAlertThreshold: null,
        notifyEmail: 42,
      }),
    );

    const view = await inTenant(() => service.getSetting());
    expect(view).toMatchObject({
      enabled: true,
      startOrphanCleanups: false,
      notifyOnDrift: false,
      maxDriftsBeforeAlert: 10,
      criticalDriftAlertThreshold: 5,
    });
    expect(view).not.toHaveProperty('notifyEmail');

    await scheduled.startScheduledRun(TENANT);
    const [config] = reconciliation.startDailyReconciliation.mock.calls[0];
    expect(config).toMatchObject({
      startOrphanCleanups: false,
      notifyOnDrift: false,
      maxDriftsBeforeAlert: 10,
      criticalDriftAlertThreshold: 5,
    });
    expect(config).not.toHaveProperty('notifyEmail');
  });
});

describe('syncAllTenants', () => {
  const setting = (tenantId: string, fields: Record<string, unknown> = {}) => ({
    ...STORED,
    tenantId,
    ...fields,
  });

  it("syncAllTenants writes every enabled tenant's schedule again and pauses the disabled ones", async () => {
    const { service, temporal, setAll } = setup();
    temporal.stored.set('t-off-reconciliation-daily', { spec: {}, action: {}, paused: false });
    setAll([
      setting('acme'),
      setting('off', { enabled: false }),
      setting('never', { enabled: false }),
    ]);
    const log = logger();

    const result = await service.syncAllTenants(log);

    expect(result).toEqual({ synced: 3, failed: [] });
    expect(temporal.stored.get('t-acme-reconciliation-daily')?.spec).toEqual({
      cronExpressions: ['30 5 * * *'],
      timezone: 'Europe/Helsinki',
    });
    expect(temporal.stored.get('t-off-reconciliation-daily')?.paused).toBe(true);
    expect(temporal.stored.has('t-never-reconciliation-daily')).toBe(false);
    expect(log.log).toHaveBeenCalledWith('Reconciliation schedules: 3 synced, 0 failed');
    expect(temporal.deadlines).toHaveLength(3);
  });

  it('syncAllTenants syncs each tenant by the setting stored when its turn comes', async () => {
    const { service, temporal, setAll, docs } = setup();
    setAll([setting('acme'), setting('beta')]);
    // beta's schedule paused by its own save of "off", which is stored while acme is synced
    temporal.stored.set('t-beta-reconciliation-daily', {
      spec: {},
      action: {},
      paused: true,
      note: "Paused by the EuroID worker: the tenant's reconciliation schedule is off",
    });
    const sync = temporal.client.withDeadline.getMockImplementation()!;
    temporal.client.withDeadline.mockImplementation(
      async (deadline: number | Date, fn: () => Promise<unknown>) => {
        if (tenantInScope() !== 'beta' && docs.get('beta')?.enabled === true) {
          docs.set('beta', { ...docs.get('beta'), enabled: false, revision: 1 });
        }
        return sync(deadline, fn);
      },
    );

    const result = await service.syncAllTenants(logger());

    expect(result).toEqual({ synced: 2, failed: [] });
    expect(temporal.stored.get('t-beta-reconciliation-daily')?.paused).toBe(true);
  });

  it('syncAllTenants syncs a tenant again when its setting was saved during that sync', async () => {
    const { service, temporal, setAll, docs } = setup();
    setAll([setting('beta')]);
    temporal.stored.set('t-beta-reconciliation-daily', { spec: {}, action: {}, paused: false });
    // The worker read "on"; an admin's save of "off" pauses and stores before the worker's
    // write lands, and that write ends the pause the save made
    let saved = false;
    const sync = temporal.client.withDeadline.getMockImplementation()!;
    temporal.client.withDeadline.mockImplementation(
      async (deadline: number | Date, fn: () => Promise<unknown>) => {
        if (!saved) {
          saved = true;
          await withTenantContext('beta', () =>
            service.updateSetting({ ...BODY, enabled: false }, ADMIN),
          );
        }
        return sync(deadline, fn);
      },
    );

    const result = await service.syncAllTenants(logger());

    expect(docs.get('beta')).toMatchObject({ enabled: false });
    expect(temporal.stored.get('t-beta-reconciliation-daily')?.paused).toBe(true);
    expect(result).toEqual({ synced: 1, failed: [] });
  });

  it('syncAllTenants goes on after a tenant whose sync fails, is refused or throws, and names it in the summary', async () => {
    const { service, temporal, setAll } = setup();
    setAll([setting('fails'), setting('refused'), setting('throws'), setting('acme')]);
    temporal.client.create.mockImplementation(async (options: ScheduleOptions) => {
      if (options.scheduleId === 't-fails-reconciliation-daily') throw new Error('UNAVAILABLE');
      if (options.scheduleId === 't-refused-reconciliation-daily') {
        throw new TypeError('Invalid schedule spec');
      }
      temporal.stored.set(options.scheduleId, {
        spec: options.spec,
        action: options.action,
        paused: false,
      });
    });
    temporal.client.withDeadline.mockImplementation(
      async (_deadline: number | Date, fn: () => Promise<unknown>) => {
        const pending = fn();
        if (temporal.client.create.mock.calls.length === 3) {
          await pending.catch(() => undefined);
          throw new Error('deadline exceeded');
        }
        return pending;
      },
    );
    const log = logger();

    const result = await service.syncAllTenants(log);

    expect(result).toEqual({ synced: 1, failed: ['fails', 'refused', 'throws'] });
    expect(temporal.stored.has('t-acme-reconciliation-daily')).toBe(true);
    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('throws'));
    expect(log.log).toHaveBeenCalledWith(
      'Reconciliation schedules: 1 synced, 3 failed: fails, refused, throws',
    );
  });

  it('syncAllTenants resolves when Temporal is not connected and when the settings cannot be read', async () => {
    const notConnected = setup();
    notConnected.provider.getClient.mockImplementation(() => {
      throw new Error('Temporal is not connected');
    });
    const log = logger();

    await expect(notConnected.service.syncAllTenants(log)).resolves.toEqual({
      synced: 0,
      failed: [],
    });
    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('Temporal is not connected'));

    const unreadable = setup();
    unreadable.model.find.mockImplementation(() => {
      throw new Error('MongoNetworkError');
    });
    const log2 = logger();

    await expect(unreadable.service.syncAllTenants(log2)).resolves.toEqual({
      synced: 0,
      failed: [],
    });
    expect(log2.warn).toHaveBeenCalledWith(expect.stringContaining('MongoNetworkError'));
  });
});

const skipEntry = (reason: string) =>
  expect.objectContaining({
    action: 'RECONCILIATION_SCHEDULED_RUN_SKIPPED',
    severity: 'warning',
    actor: RECONCILIATION_SCHEDULE_ACTOR,
    resourceType: 'workflow',
    resourceId: `t-${TENANT}-daily-recon`,
    description: expect.stringContaining(reason),
    tenantId: TENANT,
  });

describe('startScheduledRun', () => {
  it('starts the daily run with the report-only config and the schedule as actor', async () => {
    const { scheduled, reconciliation, audit } = setup();

    const result = await scheduled.startScheduledRun(TENANT);

    expect(result).toEqual({ outcome: 'started', workflowId: `t-${TENANT}-daily-recon` });
    expect(reconciliation.startDailyReconciliation).toHaveBeenCalledTimes(1);
    const [config, options] = reconciliation.startDailyReconciliation.mock.calls[0];
    expect(config).toMatchObject({
      tenantId: TENANT,
      targetSystems: ['entra-id', 'ad'],
      autoCorrect: false,
      autoCorrectTypes: [],
      requireApprovalForDeletes: true,
      startOrphanCleanups: false,
      notifyOnDrift: true,
      notifyEmail: 'admin@acme.example',
      maxDriftsBeforeAlert: 20,
      criticalDriftAlertThreshold: 4,
    });
    expect(options).toEqual({ triggeredBy: RECONCILIATION_SCHEDULE_ACTOR });
    // The start itself is audited by startDailyReconciliation
    expect(audit.logFireAndForget).not.toHaveBeenCalled();
  });

  it("passes the setting's orphan switch to the run", async () => {
    const { scheduled, reconciliation } = setup({ ...STORED, startOrphanCleanups: true });

    await scheduled.startScheduledRun(TENANT);

    expect(reconciliation.startDailyReconciliation.mock.calls[0][0].startOrphanCleanups).toBe(true);
  });

  // The daily run starts cleanups unless its config carries false itself (reconciliation.workflow.ts
  // tests `=== false`): whatever the stored switch holds, the run must get the boolean false
  it.each<[string, Record<string, unknown>]>([
    ['missing', { startOrphanCleanups: undefined }],
    ['null', { startOrphanCleanups: null }],
    ['the string "true"', { startOrphanCleanups: 'true' }],
    ['the number 1', { startOrphanCleanups: 1 }],
  ])('a stored orphan switch that is %s reaches the daily run as false', async (_case, fields) => {
    const { scheduled, reconciliation } = setup(storedWith(fields));

    await scheduled.startScheduledRun(TENANT);

    const [config] = reconciliation.startDailyReconciliation.mock.calls[0];
    expect(config.startOrphanCleanups).toBe(false);
  });

  it('starts no run and audits no skip when the tenant status cannot be read', async () => {
    const { scheduled, tenantStatus, connectorConfig, reconciliation, audit } = setup();
    tenantStatus.isActive.mockRejectedValue(new Error('MongoNetworkError: connection closed'));

    await expect(scheduled.startScheduledRun(TENANT)).rejects.toThrow('MongoNetworkError');
    expect(connectorConfig.listInstalledNames).not.toHaveBeenCalled();
    expect(reconciliation.startDailyReconciliation).not.toHaveBeenCalled();
    // The failure goes to the workflow, which retries and then audits it as a failed start
    expect(audit.logFireAndForget).not.toHaveBeenCalled();
  });

  it('skips and audits when a run of the tenant is open', async () => {
    const { scheduled, reconciliation, audit } = setup();
    reconciliation.startDailyReconciliation.mockRejectedValue(
      new WorkflowExecutionAlreadyStartedError(
        'Workflow execution already started',
        `t-${TENANT}-daily-recon`,
        'dailyReconciliationWorkflow',
      ),
    );

    const result = await scheduled.startScheduledRun(TENANT);

    expect(result).toEqual({ outcome: 'skipped', reason: 'open-run' });
    expect(audit.logFireAndForget).toHaveBeenCalledWith(skipEntry('open-run'));
  });

  it('skips a tenant that is not active and reads no connector', async () => {
    const { scheduled, tenantStatus, connectorConfig, reconciliation, audit, model } = setup();
    tenantStatus.isActive.mockResolvedValue(false);

    const result = await scheduled.startScheduledRun(TENANT);

    expect(result).toEqual({ outcome: 'skipped', reason: 'tenant-inactive' });
    expect(tenantStatus.isActive).toHaveBeenCalledWith(TENANT);
    expect(connectorConfig.listInstalledNames).not.toHaveBeenCalled();
    expect(model.findOne).not.toHaveBeenCalled();
    expect(reconciliation.startDailyReconciliation).not.toHaveBeenCalled();
    expect(audit.logFireAndForget).toHaveBeenCalledWith(skipEntry('tenant-inactive'));
  });

  it('skips when the setting is off', async () => {
    const { scheduled, reconciliation, connectorConfig, audit, setStored } = setup();
    setStored({ ...STORED, enabled: false });

    await expect(scheduled.startScheduledRun(TENANT)).resolves.toEqual({
      outcome: 'skipped',
      reason: 'schedule-disabled',
    });

    // No stored setting is off too: the defaults
    setStored(null);
    await expect(scheduled.startScheduledRun(TENANT)).resolves.toEqual({
      outcome: 'skipped',
      reason: 'schedule-disabled',
    });
    expect(connectorConfig.listInstalledNames).not.toHaveBeenCalled();
    expect(reconciliation.startDailyReconciliation).not.toHaveBeenCalled();
    expect(audit.logFireAndForget).toHaveBeenCalledWith(skipEntry('schedule-disabled'));
  });

  it('records a start that failed for good as an error entry, personal data masked', async () => {
    const { scheduled, audit } = setup();

    await scheduled.recordFailedStart(TENANT, {
      type: 'MongoServerSelectionError',
      message: `Server selection timed out for admin@acme.example ${'x'.repeat(600)}`,
    });

    expect(audit.log).toHaveBeenCalledTimes(1);
    const [entry] = audit.log.mock.calls[0];
    expect(entry).toMatchObject({
      action: 'RECONCILIATION_SCHEDULED_RUN_FAILED',
      severity: 'error',
      actor: RECONCILIATION_SCHEDULE_ACTOR,
      resourceType: 'workflow',
      resourceId: `t-${TENANT}-daily-recon`,
      tenantId: TENANT,
    });
    expect(entry.description).toMatch(/^Scheduled daily reconciliation did not start/);
    expect(entry.description).toContain('MongoServerSelectionError');
    expect(entry.description).not.toContain('admin@acme.example');
    expect(entry.description.length).toBeLessThan(400);
  });

  it('lets a failed audit write of a failed start through, so the workflow sees it', async () => {
    const { scheduled, audit } = setup();
    audit.log.mockRejectedValue(new Error('audit store down'));

    await expect(
      scheduled.recordFailedStart(TENANT, { type: 'Error', message: 'boom' }),
    ).rejects.toThrow('audit store down');
  });

  it('lets any other start failure through', async () => {
    const { scheduled, reconciliation, audit } = setup();
    reconciliation.startDailyReconciliation.mockRejectedValue(
      new Error('Temporal is not connected'),
    );

    await expect(scheduled.startScheduledRun(TENANT)).rejects.toThrow('Temporal is not connected');
    expect(audit.logFireAndForget).not.toHaveBeenCalled();
  });
});
