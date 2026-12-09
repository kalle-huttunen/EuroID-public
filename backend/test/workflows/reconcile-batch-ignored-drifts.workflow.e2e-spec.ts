/**
 * reconcileBatchWorkflow and the drifts an admin ignored, on the time-skipping Temporal test
 * server. Opt-in via TEMPORAL_E2E=1.
 *
 * An ignore is a decision: the admin accepted the drift as it is, and DriftService.recordDetection
 * keeps it ignored while the run finds the same values. A run with autoCorrect: true still
 * corrected it in the target, because the batch corrected every eligible drift detectUserDrift
 * answered. detectUserDrift flags such a drift `ignored`; behind the patch
 * reconcile-batch:skip-ignored-drifts the batch corrects none of them and still reports them.
 *
 * Proves:
 *   - With autoCorrect on, the open drift is corrected and the ignored one is not; both are
 *     reported.
 *   - A history recorded before the patch (the ignored drift corrected) still replays.
 *
 * Fixture test/fixtures/reconcile-batch-pre-skip-ignored-drifts.history.json was recorded with
 * the pre-patch workflow (commit 92b76f5c), from backend/:
 *   git show 92b76f5c:backend/src/workflows/reconcile-batch.workflow.ts \
 *     > src/workflows/reconcile-batch-pre-skip-ignored-drifts.workflow.ts
 *   TEMPORAL_E2E=1 \
 *     BATCH_IGNORED_FIXTURE_WORKFLOW=src/workflows/reconcile-batch-pre-skip-ignored-drifts.workflow.ts \
 *     npx jest -c test/jest-e2e.json reconcile-batch-ignored-drifts -t 'records the pre-patch fixture'
 *   rm src/workflows/reconcile-batch-pre-skip-ignored-drifts.workflow.ts
 */
import * as fs from 'fs';
import * as path from 'path';
import { Worker } from '@temporalio/worker';
import { reconcileBatchWorkflow } from '../../src/workflows/reconcile-batch.workflow';
import {
  DriftType,
  type ReconciliationConfig,
  type SystemDrift,
} from '../../src/workflows/workflow-types';
import {
  createWorkflowTestHarness,
  describeTemporalE2E,
  type WorkflowTestHarness,
  type WorkflowTestHarnessOptions,
} from '../helpers/workflow-test-env';
import { historyJSON } from '../helpers/history-json';

const WORKFLOWS_PATH = path.resolve(__dirname, '../../src/workflows/reconcile-batch.workflow.ts');
const PRE_PATCH_HISTORY = path.resolve(
  __dirname,
  '../fixtures/reconcile-batch-pre-skip-ignored-drifts.history.json',
);

const TENANT = 'tenant-a';
const ada = { _id: 'identity-1', email: 'ada@example.com', status: 'ACTIVE' };
const grace = { _id: 'identity-2', email: 'grace@example.com', status: 'ACTIVE' };

const nameDrift = (actualValue: string, ignored?: boolean): SystemDrift => ({
  system: 'entra-id',
  driftType: DriftType.FIELD_MISMATCH,
  field: 'displayName',
  expectedValue: 'Hub Name',
  actualValue,
  description: 'Field "displayName" differs',
  severity: 'MEDIUM',
  autoCorrect: true,
  ...(ignored ? { ignored } : {}),
});

/** What detectUserDrift finds per identity: Ada's drift an admin ignored, Grace's open. */
const driftsOf: Record<string, SystemDrift[]> = {
  'identity-1': [nameDrift('Ada L.', true)],
  'identity-2': [nameDrift('Grace H.')],
};

const config: ReconciliationConfig = {
  tenantId: TENANT,
  targetSystems: ['entra-id'],
  autoCorrect: true,
  autoCorrectTypes: [DriftType.FIELD_MISMATCH],
  requireApprovalForDeletes: true,
  notifyOnDrift: false,
  maxDriftsBeforeAlert: 0,
  criticalDriftAlertThreshold: 0,
};

describeTemporalE2E('reconcileBatchWorkflow leaves an ignored drift as it is (e2e)', () => {
  let harness: WorkflowTestHarness;
  const correctDrift = jest.fn();

  const workers = (): Omit<WorkflowTestHarnessOptions, 'workflowsPath'> => ({
    activities: {
      fetchHubUsersPage: async () => ({ users: [ada, grace], nextPageToken: null }),
      detectUserDrift: async (user: unknown) => {
        const identity = user as typeof ada;
        return {
          userId: identity._id,
          email: identity.email,
          hasDrift: true,
          hubState: identity,
          drifts: driftsOf[identity._id],
          severity: 'MEDIUM',
          detectedAt: new Date('2026-11-30T00:00:00Z'),
        };
      },
      correctDrift: (...args: unknown[]) => correctDrift(...args),
    },
  });

  const input = { config, skip: 0, limit: 2, batchIndex: 0 };

  beforeAll(async () => {
    harness = await createWorkflowTestHarness({ workflowsPath: WORKFLOWS_PATH, ...workers() });
  }, 120_000);

  afterAll(async () => {
    await harness?.shutdown();
  }, 30_000);

  beforeEach(() => {
    correctDrift.mockReset().mockImplementation(async (d: SystemDrift) => ({
      driftId: d.driftType,
      system: d.system,
      action: 'UPDATE',
      success: true,
      executedAt: new Date('2026-11-30T00:00:00Z'),
    }));
  });

  it('corrects the open drift, leaves the ignored one, and reports both', async () => {
    const result = await harness.env.client.workflow.execute(reconcileBatchWorkflow, {
      args: [input],
      taskQueue: harness.taskQueue,
      workflowId: 'batch-e2e-skip-ignored-drifts',
    });

    expect(correctDrift.mock.calls.map(([, user]) => (user as typeof ada)._id)).toEqual([
      'identity-2',
    ]);
    expect(result.corrections).toHaveLength(1);
    expect(result.drifts.flatMap((d) => d.drifts)).toHaveLength(2);
  }, 60_000);

  it('replays a history recorded before the skip-ignored-drifts patch', async () => {
    const history = JSON.parse(fs.readFileSync(PRE_PATCH_HISTORY, 'utf8'));
    await expect(
      Worker.runReplayHistory({ workflowsPath: WORKFLOWS_PATH }, history),
    ).resolves.toBeUndefined();
  }, 60_000);

  const fixtureWorkflow = process.env.BATCH_IGNORED_FIXTURE_WORKFLOW;
  (fixtureWorkflow ? it : it.skip)(
    'records the pre-patch fixture (BATCH_IGNORED_FIXTURE_WORKFLOW = the pre-patch workflow file)',
    async () => {
      const pre = await createWorkflowTestHarness({
        workflowsPath: path.resolve(process.cwd(), fixtureWorkflow ?? ''),
        ...workers(),
      });
      try {
        const handle = await pre.env.client.workflow.start(reconcileBatchWorkflow, {
          args: [input],
          taskQueue: pre.taskQueue,
          workflowId: 'batch-e2e-pre-skip-ignored-drifts',
        });
        await handle.result();
        // The pre-patch workflow corrected the ignored drift too
        expect(correctDrift).toHaveBeenCalledTimes(2);
        fs.writeFileSync(PRE_PATCH_HISTORY, historyJSON(await handle.fetchHistory()));
      } finally {
        await pre.shutdown();
      }
    },
    120_000,
  );
});
