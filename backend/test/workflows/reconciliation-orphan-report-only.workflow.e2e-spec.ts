/**
 * A daily run that records orphan accounts and starts no cleanup (startOrphanCleanups: false), on
 * the time-skipping Temporal test server. Opt-in via TEMPORAL_E2E=1.
 *
 * A scheduled run (reconciliation-schedule.ts) detects and reports. Its orphan accounts get their
 * drift and their orphan.detected event, and no cleanup starts unless the tenant turned on the
 * schedule's second switch: the cleanup disables the account after the grace period, and with a
 * schedule nobody need have looked at the list in those weeks. Behind the patch
 * reconciliation:orphan-report-only the run skips the cleanup start and the recording of its id
 * for every system, and counts the orphans in the report's orphansWithoutCleanup. Only a run
 * whose config carries startOrphanCleanups: false asks the patch.
 *
 * Proves:
 *   - A run with startOrphanCleanups: false records no cleanup id, Temporal has no cleanup for
 *     the drift, and the report says orphansWithoutCleanup: 1.
 *   - A second such run, handed the same drift by detection, leaves it as it is.
 *   - The next run without the field starts the drift's cleanup under the drift's own id and
 *     records it: the orphan is never treated as known and skipped.
 *   - A history recorded before the patch, whose config carried the field and whose run ignored
 *     it and started the cleanup, still replays.
 *
 * Fixture test/fixtures/reconciliation-pre-orphan-report-only.history.json was recorded with the
 * pre-patch workflow (commit 769cd21f), bundled with its children, from backend/:
 *   git show 769cd21f:backend/src/workflows/reconciliation.workflow.ts \
 *     > src/workflows/reconciliation-pre-orphan-report-only.workflow.ts
 *   printf '%s\n' "export * from './reconciliation-pre-orphan-report-only.workflow';" \
 *     "export * from './reconcile-batch.workflow';" "export * from './orphan-cleanup.workflow';" \
 *     > src/workflows/reconciliation-pre-orphan-report-only.entry.ts
 *   TEMPORAL_E2E=1 \
 *     RECON_REPORT_ONLY_FIXTURE_WORKFLOWS=src/workflows/reconciliation-pre-orphan-report-only.entry.ts \
 *     npx jest -c test/jest-e2e.json reconciliation-orphan-report-only \
 *     -t 'records the pre-patch fixture'
 *   rm src/workflows/reconciliation-pre-orphan-report-only.workflow.ts \
 *     src/workflows/reconciliation-pre-orphan-report-only.entry.ts
 */
import * as fs from 'fs';
import * as path from 'path';
import { Worker } from '@temporalio/worker';
import { temporal } from '@temporalio/proto';
import { Client, WorkflowNotFoundError } from '@temporalio/client';
import { dailyReconciliationWorkflow } from '../../src/workflows';
import { orphanCleanupWorkflowId } from '../../src/workflows/orphan-cleanup-id';
import type {
  ReconciliationConfig,
  ReconciliationReport,
} from '../../src/workflows/workflow-types';
import { DEFAULT_PROVISIONING_QUEUE } from '../../src/infrastructure/temporal/task-queue.config';
import {
  createWorkflowTestHarness,
  describeTemporalE2E,
  type WorkflowTestHarness,
  type WorkflowTestHarnessOptions,
} from '../helpers/workflow-test-env';
import { historyJSON } from '../helpers/history-json';
import { testDataConverter } from '../helpers/test-payload-codec';

// The worker's entry module: it exports the children too, so they run on the same worker.
const WORKFLOWS_PATH = path.resolve(__dirname, '../../src/workflows/index.ts');
const PRE_PATCH_HISTORY = path.resolve(
  __dirname,
  '../fixtures/reconciliation-pre-orphan-report-only.history.json',
);
// Child ids derive from the parent's, so the replay runs under the recorded workflow id.
const PRE_PATCH_WORKFLOW_ID = 'recon-e2e-pre-orphan-report-only';

const TENANT = 'tenant-a';
const EXTERNAL_ID = '3d0b9f4e-6a2c-4e7b-8f15-9c2a7d4e1b60';
const user = { _id: 'identity-1', email: 'ada@example.com' };

/** What runOrphanDetection returns for the drift. */
const orphanOf = (driftId: string) => ({
  driftId,
  targetSystem: 'entra-id',
  externalId: EXTERNAL_ID,
  accountIdentifier: `orphan-${driftId}@example.com`,
  tenantId: TENANT,
});

const reconConfig: ReconciliationConfig = {
  tenantId: TENANT,
  targetSystems: ['entra-id'],
  autoCorrect: false,
  autoCorrectTypes: [],
  requireApprovalForDeletes: true,
  notifyOnDrift: false,
  maxDriftsBeforeAlert: 100,
  criticalDriftAlertThreshold: 10,
};
const reportOnly: ReconciliationConfig = { ...reconConfig, startOrphanCleanups: false };

/**
 * A client of its own on the test server's connection: its result() waits for the run without
 * unlocking time skipping (the environment's client would skip time while it waits, and a
 * cleanup's grace period would pass and disable the account).
 */
function plainClient(env: WorkflowTestHarness['env']): Client {
  return new Client({
    connection: env.connection,
    namespace: env.namespace,
    dataConverter: testDataConverter,
  });
}

describeTemporalE2E('a reconciliation run that starts no orphan cleanup (e2e)', () => {
  let harness: WorkflowTestHarness;
  const driftIds = new Set<string>();
  const runOrphanDetection = jest.fn();
  const updateDriftWorkflowId = jest.fn();
  const disableOrphanAccount = jest.fn();

  const workers = (graceDays: number): Omit<WorkflowTestHarnessOptions, 'workflowsPath'> => ({
    taskQueue: DEFAULT_PROVISIONING_QUEUE,
    activities: {
      // One batch of one identity: a run over none returns before orphan detection
      getWorkflowStartTime: async () => new Date('2026-11-30T05:00:00Z'),
      getReconciliationUserCount: async () => 1,
      getReconciliationBatchPlan: async () => [{ skip: 0, limit: 1, index: 0 }],
      fetchHubUsersPage: async () => ({ users: [user], nextPageToken: null }),
      detectUserDrift: async () => ({ email: user.email, hasDrift: false, drifts: [] }),
      runOrphanDetection: (...args: unknown[]) => runOrphanDetection(...args),
      updateDriftWorkflowId: (...args: unknown[]) => updateDriftWorkflowId(...args),
      generateReport: async () => ({ reportId: 'report-1', tenantId: TENANT, drifts: [] }),
      // orphanCleanupWorkflow
      getOrphanConfig: async () => ({
        gracePeriodDays: graceDays,
        extendedGraceDays: graceDays,
        autoDeleteAfterExtended: false,
      }),
      emitOrphanDetected: async () => undefined,
      confirmOrphan: async () => ({ orphan: true }),
      disableOrphanAccount: (...args: unknown[]) => disableOrphanAccount(...args),
      setOrphanDisabledAt: async () => undefined,
      deleteOrphanAccount: async () => ({ success: true }),
      updateOrphanDriftStatus: async () => undefined,
      adoptOrphanAccount: async () => true,
    },
  });

  /** Runs a daily reconciliation to its end (no time skipped) and answers its report. */
  async function dailyRun(
    workflowId: string,
    config: ReconciliationConfig,
  ): Promise<ReconciliationReport> {
    const run = await plainClient(harness.env).workflow.start(dailyReconciliationWorkflow, {
      args: [config],
      taskQueue: harness.taskQueue,
      workflowId,
    });
    return run.result();
  }

  const cleanupOf = (driftId: string) =>
    harness.env.client.workflow.getHandle(orphanCleanupWorkflowId(TENANT, driftId));

  beforeAll(async () => {
    // A grace period of 30 days: with no time skipped it does not pass during the test
    harness = await createWorkflowTestHarness({ workflowsPath: WORKFLOWS_PATH, ...workers(30) });
    // A deployment registers TenantId; the test server must too (cleanups inherit it)
    await harness.env.connection.operatorService.addSearchAttributes({
      namespace: harness.env.namespace ?? 'default',
      searchAttributes: {
        TenantId: temporal.api.enums.v1.IndexedValueType.INDEXED_VALUE_TYPE_KEYWORD,
      },
    });
  }, 120_000);

  afterAll(async () => {
    await harness?.shutdown();
  }, 30_000);

  beforeEach(() => {
    driftIds.clear();
    runOrphanDetection.mockReset();
    updateDriftWorkflowId.mockReset().mockResolvedValue(undefined);
    disableOrphanAccount.mockReset().mockResolvedValue(true);
  });

  // A cleanup left waiting would be time-skipped by a later result() and act then
  afterEach(async () => {
    for (const driftId of driftIds) {
      const cleanup = cleanupOf(driftId);
      const running = await cleanup
        .describe()
        .then(({ status }) => status.name === 'RUNNING')
        .catch(() => false);
      if (running) await cleanup.terminate('test done');
    }
  });

  it('a run with startOrphanCleanups: false records the orphan and starts no cleanup', async () => {
    driftIds.add('drift-1');
    runOrphanDetection.mockResolvedValue([orphanOf('drift-1')]);

    const report = await dailyRun('recon-e2e-report-only-1', reportOnly);

    expect(runOrphanDetection).toHaveBeenCalledWith('entra-id', TENANT);
    expect(updateDriftWorkflowId).not.toHaveBeenCalled();
    await expect(cleanupOf('drift-1').describe()).rejects.toBeInstanceOf(WorkflowNotFoundError);
    expect(report.orphansWithoutCleanup).toBe(1);
  }, 60_000);

  it('a second run with startOrphanCleanups: false leaves the orphan as it is', async () => {
    driftIds.add('drift-2');
    // Detection hands an open orphan drift without a cleanup id to every run
    runOrphanDetection.mockResolvedValue([orphanOf('drift-2')]);

    await dailyRun('recon-e2e-report-only-2a', reportOnly);
    const second = await dailyRun('recon-e2e-report-only-2b', reportOnly);

    expect(runOrphanDetection).toHaveBeenCalledTimes(2);
    expect(updateDriftWorkflowId).not.toHaveBeenCalled();
    await expect(cleanupOf('drift-2').describe()).rejects.toBeInstanceOf(WorkflowNotFoundError);
    expect(second.orphansWithoutCleanup).toBe(1);
  }, 60_000);

  it('the next run without the field starts the cleanup of that orphan', async () => {
    driftIds.add('drift-3');
    runOrphanDetection.mockResolvedValue([orphanOf('drift-3')]);
    await dailyRun('recon-e2e-report-only-3a', reportOnly);
    expect(updateDriftWorkflowId).not.toHaveBeenCalled();

    await dailyRun('recon-e2e-report-only-3b', reconConfig);

    const cleanupId = orphanCleanupWorkflowId(TENANT, 'drift-3');
    expect(updateDriftWorkflowId).toHaveBeenCalledWith('drift-3', cleanupId, TENANT);
    expect((await cleanupOf('drift-3').describe()).status.name).toBe('RUNNING');
    // Still in its grace period: nothing disabled
    expect(disableOrphanAccount).not.toHaveBeenCalled();
  }, 60_000);

  it('replays a history recorded before the patch, whose config carried the field and whose run started the cleanup', async () => {
    const history = JSON.parse(fs.readFileSync(PRE_PATCH_HISTORY, 'utf8'));
    await expect(
      Worker.runReplayHistory({ workflowsPath: WORKFLOWS_PATH }, history, PRE_PATCH_WORKFLOW_ID),
    ).resolves.toBeUndefined();
  }, 60_000);

  const fixtureWorkflows = process.env.RECON_REPORT_ONLY_FIXTURE_WORKFLOWS;
  (fixtureWorkflows ? it : it.skip)(
    'records the pre-patch fixture (RECON_REPORT_ONLY_FIXTURE_WORKFLOWS = entry of the pre-patch bundle)',
    async () => {
      const pre = await createWorkflowTestHarness({
        workflowsPath: path.resolve(process.cwd(), fixtureWorkflows ?? ''),
        ...workers(30),
      });
      try {
        await pre.env.connection.operatorService.addSearchAttributes({
          namespace: pre.env.namespace ?? 'default',
          searchAttributes: {
            TenantId: temporal.api.enums.v1.IndexedValueType.INDEXED_VALUE_TYPE_KEYWORD,
          },
        });
        runOrphanDetection.mockResolvedValue([orphanOf('drift-1')]);
        const run = await plainClient(pre.env).workflow.start(dailyReconciliationWorkflow, {
          args: [reportOnly],
          taskQueue: pre.taskQueue,
          workflowId: PRE_PATCH_WORKFLOW_ID,
        });
        await run.result();
        // The pre-patch run ignores the field and starts the cleanup
        const cleanupId = orphanCleanupWorkflowId(TENANT, 'drift-1');
        expect(updateDriftWorkflowId).toHaveBeenCalledWith('drift-1', cleanupId, TENANT);
        fs.writeFileSync(PRE_PATCH_HISTORY, historyJSON(await run.fetchHistory()));
        await pre.env.client.workflow.getHandle(cleanupId).terminate('fixture recorded');
      } finally {
        await pre.shutdown();
      }
    },
    120_000,
  );
});
