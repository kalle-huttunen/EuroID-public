/**
 * The check of backfilled access baselines and the removal a policy-admin approved, on the
 * time-skipping Temporal test server with mocked activities. Opt-in via TEMPORAL_E2E=1.
 *
 * baselineVerificationWorkflow (one pass per tenant) proves:
 *   - every listed identity is checked once, one page per run (continue-as-new after a page);
 *   - each planned system is read on its connector's own queue, and what the readers found is
 *     recorded; a read that fails records that system as unchecked and the pass goes on;
 *   - the pass changes no target.
 * baselineRemovalWorkflow (one removal per identity) proves:
 *   - it removes only what was approved and a fresh check in the same run still finds, by the
 *     native id the read returned, and nothing while the pipeline is not deployed;
 *   - each system is tried after another failed, and the run is reported as a mover outcome with
 *     trigger baseline-verification and no applied attributes;
 *   - the record is settled also when recording the outcome fails or the removal is cancelled.
 *
 * Both workflow types are new: no history from before them exists, so no replay fixture.
 */
import * as path from 'path';
import { WorkflowFailedError } from '@temporalio/client';
import { ApplicationFailure } from '@temporalio/common';
import { QUEUE_NAMES } from '../../src/infrastructure/temporal/task-queue.config';
import type {
  BaselineCheckPlan,
  BaselineRemovalOutcome,
  BaselineSystemPlan,
  HeldAccessResult,
  HeldAccessTask,
} from '../../src/shared/types/baseline-check';
import type { MoverAccessTask, MoverOutcome } from '../../src/shared/types/mover';
import type { BaselineVerificationInput } from '../../src/workflows/baseline-verification.workflow';
import type { BaselineRemovalInput } from '../../src/workflows/baseline-removal.workflow';
import {
  createWorkflowTestHarness,
  describeTemporalE2E,
  type WorkflowTestHarness,
} from '../helpers/workflow-test-env';

const WORKFLOWS_PATH = path.resolve(__dirname, '../../src/workflows/index.ts');
const TENANT = 'tenant-a';
const CONNECTOR_QUEUES = {
  entra: QUEUE_NAMES['entra'],
  ad: QUEUE_NAMES['ad'],
  okta: QUEUE_NAMES['okta'],
  scim: QUEUE_NAMES['scim'],
} as const;
type Connector = keyof typeof CONNECTOR_QUEUES;

const SALES = 'aaaaaaaa-0000-4000-8000-000000000001';
const FINANCE = 'aaaaaaaa-0000-4000-8000-000000000002';
const HR = 'aaaaaaaa-0000-4000-8000-000000000003';
const AD_SALES = 'CN=Sales,OU=Groups,DC=acme,DC=test';

const entraPlan: BaselineSystemPlan = {
  system: 'entra',
  connector: 'entra',
  candidates: [
    { type: 'group', targetId: SALES, sourcePolicy: 'Sales access' },
    { type: 'group', targetId: FINANCE, sourcePolicy: 'Finance access' },
    { type: 'group', targetId: HR, sourcePolicy: 'HR access' },
  ],
  justified: [],
};
const adPlan: BaselineSystemPlan = {
  system: 'ad',
  connector: 'ad',
  candidates: [{ type: 'group', targetId: AD_SALES, sourcePolicy: 'Sales access' }],
  justified: [],
};
const oktaPlan: BaselineSystemPlan = {
  system: 'okta',
  connector: 'okta',
  candidates: [{ type: 'group', targetId: '00g-sales', sourcePolicy: 'Sales access' }],
  justified: [],
};
const checkPlan = (...systems: BaselineSystemPlan[]): BaselineCheckPlan => ({
  outcome: 'check',
  systems,
  unchecked: [],
  requestGrants: [],
});
const held = (...ids: string[]): HeldAccessResult => ({
  held: ids.map((id) => ({ type: 'group', targetId: id, nativeId: id, name: `name of ${id}` })),
  unreadable: [],
});

describeTemporalE2E('backfilled baseline check and removal workflows (e2e)', () => {
  let harness: WorkflowTestHarness;
  const listBackfilledBaselines = jest.fn();
  const planBaselineCheck = jest.fn();
  const recordBaselineCheck = jest.fn();
  const settleBaselineDecision = jest.fn();
  const getPipelineStatus = jest.fn();
  const recordMoverOutcome = jest.fn();
  /** One reader, one remover and one mover applier per connector queue. */
  const readers = Object.fromEntries(
    Object.keys(CONNECTOR_QUEUES).map((c) => [c, jest.fn()]),
  ) as Record<Connector, jest.Mock>;
  const removers = Object.fromEntries(
    Object.keys(CONNECTOR_QUEUES).map((c) => [c, jest.fn()]),
  ) as Record<Connector, jest.Mock>;
  const appliers = Object.fromEntries(
    Object.keys(CONNECTOR_QUEUES).map((c) => [c, jest.fn()]),
  ) as Record<Connector, jest.Mock>;

  beforeAll(async () => {
    harness = await createWorkflowTestHarness({
      workflowsPath: WORKFLOWS_PATH,
      taskQueue: 'provisioning-default',
      activities: {
        listBackfilledBaselines: (...a: unknown[]) => listBackfilledBaselines(...a),
        planBaselineCheck: (...a: unknown[]) => planBaselineCheck(...a),
        recordBaselineCheck: (...a: unknown[]) => recordBaselineCheck(...a),
        settleBaselineDecision: (...a: unknown[]) => settleBaselineDecision(...a),
        getPipelineStatus: (...a: unknown[]) => getPipelineStatus(...a),
        recordMoverOutcome: (...a: unknown[]) => recordMoverOutcome(...a),
      },
      queueWorkers: (Object.keys(CONNECTOR_QUEUES) as Connector[]).map((c) => ({
        taskQueue: CONNECTOR_QUEUES[c],
        activities: {
          readHeldAccess: (...a: unknown[]) => readers[c](...a),
          removeHeldAccess: (...a: unknown[]) => removers[c](...a),
          applyMoverAccess: (...a: unknown[]) => appliers[c](...a),
        },
      })),
    });
  }, 120_000);

  afterAll(async () => {
    await harness?.shutdown();
  }, 30_000);

  beforeEach(() => {
    for (const mock of [
      listBackfilledBaselines,
      planBaselineCheck,
      recordBaselineCheck,
      settleBaselineDecision,
      getPipelineStatus,
      recordMoverOutcome,
      ...Object.values(readers),
      ...Object.values(removers),
      ...Object.values(appliers),
    ]) {
      mock.mockReset();
    }
    listBackfilledBaselines.mockResolvedValue([]);
    planBaselineCheck.mockResolvedValue(checkPlan());
    recordBaselineCheck.mockResolvedValue('verified');
    settleBaselineDecision.mockResolvedValue('verified');
    getPipelineStatus.mockResolvedValue('DEPLOYED');
    recordMoverOutcome.mockResolvedValue(undefined);
    for (const c of Object.keys(CONNECTOR_QUEUES) as Connector[]) {
      readers[c].mockResolvedValue(held());
      removers[c].mockImplementation(async (task: MoverAccessTask) => ({
        changed: task.operations.length,
        unchanged: 0,
      }));
      appliers[c].mockResolvedValue({ changed: 0, unchanged: 0 });
    }
  });

  let seq = 0;
  const uniqueTenant = () => `${TENANT}-${Date.now()}-${seq++}`;

  const runPass = async (input: Partial<BaselineVerificationInput> = {}) => {
    const tenantId = input.tenantId ?? uniqueTenant();
    const workflowId = `t-${tenantId}-baseline-verification`;
    const handle = await harness.env.client.workflow.start('baselineVerificationWorkflow', {
      taskQueue: harness.taskQueue,
      workflowId,
      args: [{ tenantId, pageSize: 2, ...input } satisfies BaselineVerificationInput],
    });
    return { handle, tenantId, workflowId };
  };

  const startRemoval = async (input: Partial<BaselineRemovalInput> = {}) => {
    const tenantId = input.tenantId ?? uniqueTenant();
    const identityId = input.identityId ?? 'id-1';
    const workflowId = `t-${tenantId}-baseline-removal-${identityId}`;
    const handle = await harness.env.client.workflow.start('baselineRemovalWorkflow', {
      taskQueue: harness.taskQueue,
      workflowId,
      args: [
        {
          identityId,
          tenantId,
          remove: [],
          keep: [],
          decidedBy: 'admin@acme.test',
          ...input,
        } satisfies BaselineRemovalInput,
      ],
    });
    return { handle, tenantId, workflowId };
  };

  const settled = () =>
    settleBaselineDecision.mock.calls.map(([, outcome]) => outcome as BaselineRemovalOutcome);
  const outcomes = () => recordMoverOutcome.mock.calls.map(([o]) => o as MoverOutcome);
  const removalTasks = (c: Connector) =>
    removers[c].mock.calls.map(([task]) => task as MoverAccessTask);

  describe('baselineVerificationWorkflow', () => {
    it('checks every listed identity once and continues as new after each page', async () => {
      const pages: Record<string, string[]> = { start: ['a', 'b'], b: ['c', 'd'], d: [] };
      listBackfilledBaselines.mockImplementation(async (_t: string, after: string | null) => {
        return pages[after ?? 'start'];
      });

      const { handle } = await runPass();
      const counts = await handle.result();

      expect(planBaselineCheck.mock.calls.map(([id]) => id)).toEqual(['a', 'b', 'c', 'd']);
      expect(recordBaselineCheck.mock.calls.map(([id]) => id)).toEqual(['a', 'b', 'c', 'd']);
      expect(listBackfilledBaselines.mock.calls.map(([, after, limit]) => [after, limit])).toEqual([
        [null, 2],
        ['b', 2],
        ['d', 2],
      ]);
      expect(counts).toEqual({ verified: 4 });
      // The handle start answered follows the chain: describe() reads its latest run
      const latest = await handle.describe();
      expect(latest.runId).not.toBe(handle.firstExecutionRunId);
    }, 60_000);

    it('reads each planned system on its own queue and records what the readers found', async () => {
      listBackfilledBaselines.mockResolvedValueOnce(['id-1']);
      const plan = checkPlan(entraPlan, adPlan);
      planBaselineCheck.mockResolvedValue(plan);
      readers.entra.mockResolvedValue({
        held: [{ type: 'group', targetId: SALES, nativeId: SALES, name: 'Sales' }],
        unreadable: [{ targetId: HR, reason: 'Two groups are named HR' }],
      });
      readers.ad.mockResolvedValue(held(AD_SALES));

      const { handle, tenantId, workflowId } = await runPass();
      await handle.result();

      expect(readers.entra).toHaveBeenCalledTimes(1);
      expect(readers.entra.mock.calls[0]).toEqual([
        { identityId: 'id-1', connector: 'entra', candidates: entraPlan.candidates },
        tenantId,
        workflowId,
      ] satisfies [HeldAccessTask, string, string]);
      expect((readers.ad.mock.calls[0][0] as HeldAccessTask).connector).toBe('ad');
      expect(readers.okta).not.toHaveBeenCalled();
      expect(recordBaselineCheck.mock.calls[0]).toEqual([
        'id-1',
        plan,
        {
          findings: [
            {
              system: 'entra',
              connector: 'entra',
              type: 'group',
              targetId: SALES,
              nativeId: SALES,
              name: 'Sales',
              sourcePolicy: 'Sales access',
            },
            {
              system: 'ad',
              connector: 'ad',
              type: 'group',
              targetId: AD_SALES,
              nativeId: AD_SALES,
              name: `name of ${AD_SALES}`,
              sourcePolicy: 'Sales access',
            },
          ],
          unchecked: [{ system: 'entra', reason: `${HR}: Two groups are named HR` }],
        },
        tenantId,
        workflowId,
      ]);
    }, 60_000);

    it('records a system whose read fails as unchecked and goes on with the next identity', async () => {
      listBackfilledBaselines.mockResolvedValueOnce(['id-1', 'id-2']);
      planBaselineCheck.mockResolvedValue(checkPlan(entraPlan, adPlan));
      readers.entra.mockRejectedValueOnce(
        ApplicationFailure.nonRetryable('entra: Insufficient privileges (HTTP 403)', 'X'),
      );
      readers.ad.mockResolvedValue(held(AD_SALES));
      recordBaselineCheck.mockResolvedValueOnce('pending-review');

      const { handle } = await runPass();
      const counts = await handle.result();

      const first = recordBaselineCheck.mock.calls[0][2];
      expect(first.unchecked).toEqual([
        { system: 'entra', reason: 'entra: Insufficient privileges (HTTP 403)' },
      ]);
      expect(first.findings.map((f: { system: string }) => f.system)).toEqual(['ad']);
      expect(recordBaselineCheck.mock.calls.map(([id]) => id)).toEqual(['id-1', 'id-2']);
      expect(counts).toEqual({ 'pending-review': 1, verified: 1 });
    }, 60_000);

    it('records a plan that fails as one unchecked entry and no finding', async () => {
      listBackfilledBaselines.mockResolvedValueOnce(['id-1']);
      planBaselineCheck.mockRejectedValue(
        ApplicationFailure.nonRetryable('A role bundle cannot be resolved', 'X'),
      );
      recordBaselineCheck.mockResolvedValueOnce('incomplete');

      const { handle } = await runPass();
      await handle.result();

      const [, plan, result] = recordBaselineCheck.mock.calls[0];
      const unchecked = [{ system: 'policies', reason: 'A role bundle cannot be resolved' }];
      expect(plan).toEqual({ outcome: 'check', systems: [], unchecked, requestGrants: [] });
      expect(result).toEqual({ findings: [], unchecked });
    }, 60_000);

    it('changes no target', async () => {
      listBackfilledBaselines.mockResolvedValueOnce(['id-1']);
      planBaselineCheck.mockResolvedValue(checkPlan(entraPlan, adPlan, oktaPlan));
      readers.entra.mockResolvedValue(held(SALES, FINANCE));
      readers.ad.mockResolvedValue(held(AD_SALES));
      readers.okta.mockResolvedValue(held('00g-sales'));

      const { handle } = await runPass();
      await handle.result();

      expect(recordBaselineCheck.mock.calls[0][2].findings).toHaveLength(4);
      for (const c of Object.keys(CONNECTOR_QUEUES) as Connector[]) {
        expect(removers[c]).not.toHaveBeenCalled();
        expect(appliers[c]).not.toHaveBeenCalled();
      }
      expect(recordMoverOutcome).not.toHaveBeenCalled();
    }, 60_000);
  });

  describe('baselineRemovalWorkflow', () => {
    const ref = (nativeId: string, system = 'entra') => ({ system, type: 'group', nativeId });

    it('removes only what was approved and the fresh check still finds', async () => {
      planBaselineCheck.mockResolvedValue(checkPlan(entraPlan));
      // Approved A (SALES) and B (FINANCE); the fresh read finds B and C (HR)
      readers.entra.mockResolvedValue(held(FINANCE, HR));

      const { handle } = await startRemoval({
        remove: [ref(SALES), ref(FINANCE)],
        keep: [],
      });
      await handle.result();

      expect(removalTasks('entra')).toEqual([
        {
          identityId: 'id-1',
          connector: 'entra',
          operations: [{ type: 'group', action: 'remove', targetId: FINANCE }],
        },
      ]);
      const [outcome] = settled();
      expect(outcome.removed).toEqual([ref(FINANCE)]);
      expect(outcome.fresh?.findings.map((f) => f.nativeId)).toEqual([FINANCE, HR]);
      expect(outcome.failures).toEqual([]);
      expect(outcome.decidedBy).toBe('admin@acme.test');
    }, 60_000);

    it('removes nothing while the pipeline is not deployed and says why', async () => {
      getPipelineStatus.mockResolvedValue('PAUSED');

      const { handle } = await startRemoval({ remove: [ref(SALES)] });
      await handle.result();

      expect(planBaselineCheck).not.toHaveBeenCalled();
      expect(readers.entra).not.toHaveBeenCalled();
      expect(removers.entra).not.toHaveBeenCalled();
      expect(outcomes()).toEqual([
        expect.objectContaining({
          trigger: 'baseline-verification',
          status: 'skipped',
          reason: 'The provisioning pipeline is paused.',
          systems: [],
        }),
      ]);
      expect(settled()).toEqual([
        expect.objectContaining({
          plan: null,
          fresh: null,
          removed: [],
          failures: [{ system: 'pipeline', reason: 'The provisioning pipeline is paused.' }],
        }),
      ]);
    }, 60_000);

    it('goes on with the next system after one fails and reports the failure', async () => {
      planBaselineCheck.mockResolvedValue(checkPlan(entraPlan, oktaPlan));
      readers.entra.mockResolvedValue(held(SALES));
      readers.okta.mockResolvedValue(held('00g-sales'));
      removers.entra.mockRejectedValue(
        ApplicationFailure.nonRetryable('entra: Insufficient privileges (HTTP 403)', 'X'),
      );

      const { handle } = await startRemoval({
        remove: [ref(SALES), ref('00g-sales', 'okta')],
      });
      await handle.result();

      expect(removalTasks('okta')).toHaveLength(1);
      expect(outcomes()[0]).toEqual(
        expect.objectContaining({
          status: 'failed',
          removed: 1,
          systems: [
            {
              system: 'entra',
              outcome: 'failed',
              added: [],
              removed: [`name of ${SALES}`],
              reason: 'entra: Insufficient privileges (HTTP 403)',
            },
            { system: 'okta', outcome: 'updated', added: [], removed: ['name of 00g-sales'] },
          ],
        }),
      );
      const [outcome] = settled();
      expect(outcome.removed).toEqual([ref('00g-sales', 'okta')]);
      expect(outcome.failures).toEqual([
        { system: 'entra', reason: 'entra: Insufficient privileges (HTTP 403)' },
      ]);
    }, 60_000);

    it('reports the removal as a mover outcome with trigger baseline-verification and no applied attributes', async () => {
      planBaselineCheck.mockResolvedValue(checkPlan(entraPlan));
      readers.entra.mockResolvedValue(held(SALES));

      const { handle, tenantId, workflowId } = await startRemoval({ remove: [ref(SALES)] });
      await handle.result();

      expect(recordMoverOutcome).toHaveBeenCalledTimes(1);
      const [outcome, applied, tenant] = recordMoverOutcome.mock.calls[0];
      expect(applied).toBeUndefined();
      expect(tenant).toBe(tenantId);
      expect(outcome).toEqual({
        identityId: 'id-1',
        workflowId,
        trigger: 'baseline-verification',
        status: 'completed',
        changedFields: [],
        added: 0,
        removed: 1,
        systems: [
          { system: 'entra', outcome: 'updated', added: [], removed: [`name of ${SALES}`] },
        ],
        durationMs: expect.any(Number),
      });
      expect(settleBaselineDecision.mock.calls[0][2]).toBe(tenantId);
      expect(settleBaselineDecision.mock.calls[0][3]).toBe(workflowId);
    }, 60_000);

    it('never asks removeHeldAccess for a native id that readHeldAccess did not return in the same run', async () => {
      planBaselineCheck.mockResolvedValue(checkPlan(entraPlan));
      // The read answers a membership no candidate named; the approved SALES is no longer held
      const unplanned = 'bbbbbbbb-0000-4000-8000-000000000009';
      readers.entra.mockResolvedValue({
        held: [{ type: 'group', targetId: unplanned, nativeId: unplanned }],
        unreadable: [],
      });

      const { handle } = await startRemoval({ remove: [ref(SALES), ref(unplanned)] });
      await handle.result();

      expect(removers.entra).not.toHaveBeenCalled();
      expect(outcomes()[0].status).toBe('no-change');
      expect(settled()[0].fresh?.findings).toEqual([]);
      expect(settled()[0].removed).toEqual([]);
    }, 60_000);

    it('settles the record when recording the outcome fails', async () => {
      planBaselineCheck.mockResolvedValue(checkPlan(entraPlan));
      readers.entra.mockResolvedValue(held(SALES));
      recordMoverOutcome.mockRejectedValue(ApplicationFailure.nonRetryable('Mongo down', 'X'));

      const { handle } = await startRemoval({ remove: [ref(SALES)] });

      await expect(handle.result()).rejects.toBeInstanceOf(WorkflowFailedError);
      expect(settleBaselineDecision).toHaveBeenCalledTimes(1);
      expect(settled()[0].removed).toEqual([ref(SALES)]);
    }, 60_000);

    it('settles the record when the removal is cancelled', async () => {
      planBaselineCheck.mockResolvedValue(checkPlan(entraPlan));
      readers.entra.mockResolvedValue(held(SALES));
      let release: () => void = () => undefined;
      let started: () => void = () => undefined;
      const removing = new Promise<void>((resolve) => (started = resolve));
      removers.entra.mockImplementation(async () => {
        started();
        await new Promise<void>((resolve) => (release = resolve));
        return { changed: 1, unchanged: 0 };
      });

      const { handle } = await startRemoval({ remove: [ref(SALES)] });
      await removing;
      await handle.cancel();

      await expect(handle.result()).rejects.toBeInstanceOf(WorkflowFailedError);
      release();
      expect(settleBaselineDecision).toHaveBeenCalledTimes(1);
      const [outcome] = settled();
      expect(outcome.removed).toEqual([]);
      expect(outcome.failures).toEqual([
        { system: 'removal', reason: 'The removal was cancelled before it finished.' },
      ]);
    }, 60_000);

    it('applies nothing for an identity whose baseline is no longer backfilled and hands the gone plan to the settle call', async () => {
      planBaselineCheck.mockResolvedValue({ outcome: 'gone' });

      const { handle } = await startRemoval({ remove: [ref(SALES)] });
      await handle.result();

      expect(readers.entra).not.toHaveBeenCalled();
      expect(removers.entra).not.toHaveBeenCalled();
      expect(outcomes()[0]).toEqual(expect.objectContaining({ status: 'skipped' }));
      expect(settled()).toEqual([
        expect.objectContaining({ plan: { outcome: 'gone' }, fresh: null, removed: [] }),
      ]);
    }, 60_000);
  });
});
