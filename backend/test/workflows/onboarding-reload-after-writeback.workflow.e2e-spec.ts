/**
 * Onboarding after Entra ID writeback changes the identity's email and/or after bulk provisioning
 * created an `entra-id` entry, end to end on the time-skipping Temporal test server. Opt-in via
 * TEMPORAL_E2E=1.
 *
 * Before `onboarding:reload-after-writeback` and `onboarding:provisioned-by-system-key`:
 * - Post-writeback `getIdentityByEmail` queried the pre-writeback email, missed when Entra ID
 *   generated a new email, and left subsequent targets (e.g. AD) with the stale profile.
 * - `provEntry` compared `p.targetSystem === system` literally, missing `'entra-id'` entries
 *   created by bulk provisioning when the canvas named `'entra'`.
 *
 * Fixture test/fixtures/onboarding-pre-reload-after-writeback.history.json was recorded with the
 * pre-patch workflow before adding those patches.
 */
import * as fs from 'fs';
import * as path from 'path';
import { Worker } from '@temporalio/worker';
import { onboardingWorkflow } from '../../src/workflows/onboarding.workflow';
import {
  createWorkflowTestHarness,
  describeTemporalE2E,
  type WorkflowTestHarness,
  type WorkflowTestHarnessOptions,
} from '../helpers/workflow-test-env';
import { historyJSON } from '../helpers/history-json';

const WORKFLOWS_PATH = path.resolve(__dirname, '../../src/workflows/onboarding.workflow.ts');
const PRE_PATCH_HISTORY = path.resolve(
  __dirname,
  '../fixtures/onboarding-pre-reload-after-writeback.history.json',
);
const TENANT = 'tenant-a';

const hrUser = { email: 'ada@hr.example', firstName: 'Ada', lastName: 'Lovelace' };
const corpUser = { email: 'ada@corp.example', firstName: 'Ada', lastName: 'Lovelace' };
const groupOp = { target: 'all', type: 'group', action: 'add', targetId: 'engineering' };

describeTemporalE2E('onboarding: reload after email writeback & normalized provisioning lookup (e2e)', () => {
  let harness: WorkflowTestHarness;
  const setProvisioningStatus = jest.fn();
  const writebackToIdentity = jest.fn();
  const provisionUserToEntra = jest.fn();
  const provisionUserToAd = jest.fn();
  const getIdentityByEmail = jest.fn();
  const getIdentityById = jest.fn();

  const workers = (): Omit<WorkflowTestHarnessOptions, 'workflowsPath'> => ({
    taskQueue: 'provisioning-default',
    activities: {
      getActiveTargetSystems: async () => ['entra', 'ad'],
      getConnectorConfig: async (id: unknown) => (id === 'ad' ? { host: 'dc1.corp' } : null),
      getEdgeConditions: async () => null,
      getPipelineStatus: async () => 'DEPLOYED',
      recordProvisioningOutcome: async () => undefined,
      fetchNewHires: async () => [hrUser],
      saveToHub: async () => 'identity-1',
      getUserByEmail: async () => hrUser,
      getIdentityByEmail: (...args: unknown[]) => getIdentityByEmail(...args),
      getIdentityById: (...args: unknown[]) => getIdentityById(...args),
      setProvisioningStatus: (...args: unknown[]) => setProvisioningStatus(...args),
      evaluateUser: async () => ({ operations: [groupOp] }),
      getReviewExcludedTargets: async () => [],
      writebackToIdentity: (...args: unknown[]) => writebackToIdentity(...args),
      writebackToHrSource: async () => undefined,
    },
    queueWorkers: [
      {
        taskQueue: 'provisioning-entra',
        activities: {
          isEntraConfigured: async () => true,
          checkEntraHealth: async () => true,
          provisionUserToEntra: (...args: unknown[]) => provisionUserToEntra(...args),
        },
      },
      {
        taskQueue: 'provisioning-ad',
        activities: {
          checkAdHealth: async () => true,
          provisionUserToAd: (...args: unknown[]) => provisionUserToAd(...args),
        },
      },
    ],
  });

  beforeAll(async () => {
    harness = await createWorkflowTestHarness({ workflowsPath: WORKFLOWS_PATH, ...workers() });
  }, 120_000);

  afterAll(async () => {
    await harness?.shutdown();
  }, 30_000);

  beforeEach(() => {
    let writebackDone = false;
    setProvisioningStatus.mockReset().mockResolvedValue(undefined);
    writebackToIdentity.mockReset().mockImplementation(async () => {
      writebackDone = true;
      return { success: true, updatedFields: ['email', 'objectId'] };
    });
    provisionUserToEntra.mockReset().mockResolvedValue({
      success: true,
      objectId: 'entra-1',
      generatedAttributes: { mail: corpUser.email },
    });
    provisionUserToAd.mockReset().mockResolvedValue({ success: true, objectId: 'CN=Ada' });
    getIdentityByEmail.mockReset().mockImplementation(async (email: unknown) => {
      if (!writebackDone && email === hrUser.email) {
        return { _id: 'identity-1', profile: hrUser, provisioning: [] };
      }
      if (writebackDone && email === corpUser.email) {
        return { _id: 'identity-1', profile: corpUser, provisioning: [] };
      }
      return null;
    });
    getIdentityById.mockReset().mockResolvedValue({
      _id: 'identity-1',
      profile: corpUser,
      provisioning: [{ targetSystem: 'entra', status: 'SYNCED', writebackComplete: true }],
    });
  });

  const run = (id: string) =>
    harness.env.client.workflow.execute(onboardingWorkflow, {
      args: [{ tenantId: TENANT, targetEmail: hrUser.email }],
      taskQueue: harness.taskQueue,
      workflowId: `onboarding-e2e-reload-${id}`,
    });

  it('falls back to getIdentityById when email writeback changed the address, so AD receives the new email', async () => {
    await expect(run('reload')).resolves.toBe(`Dynamic onboarding complete for ${hrUser.email}.`);

    expect(getIdentityById).toHaveBeenCalledWith(
      'identity-1',
      TENANT,
      'onboarding-e2e-reload-reload',
    );
    expect(provisionUserToAd).toHaveBeenCalledWith(
      expect.objectContaining({ email: corpUser.email }),
      expect.anything(),
      expect.anything(),
      TENANT,
      'onboarding-e2e-reload-reload',
    );
  }, 60_000);

  it('skips an entra target already SYNCED with writebackComplete under entra-id (bulk provisioning)', async () => {
    getIdentityByEmail.mockResolvedValue({
      _id: 'identity-1',
      profile: hrUser,
      provisioning: [{ targetSystem: 'entra-id', status: 'SYNCED', writebackComplete: true }],
    });

    await expect(run('skip-normalized')).resolves.toBe(
      `Dynamic onboarding complete for ${hrUser.email}.`,
    );

    expect(provisionUserToEntra).not.toHaveBeenCalled();
    expect(provisionUserToAd).toHaveBeenCalledTimes(1);
  }, 60_000);

  it('replays a history recorded before the reload-after-writeback patch', async () => {
    const history = JSON.parse(fs.readFileSync(PRE_PATCH_HISTORY, 'utf8'));
    await expect(
      Worker.runReplayHistory({ workflowsPath: WORKFLOWS_PATH }, history),
    ).resolves.toBeUndefined();
  }, 60_000);

  const fixtureWorkflow = process.env.RELOAD_FIXTURE_WORKFLOW;
  (fixtureWorkflow ? it : it.skip)(
    'records the pre-patch fixture (RELOAD_FIXTURE_WORKFLOW = the pre-patch workflow file)',
    async () => {
      const pre = await createWorkflowTestHarness({
        workflowsPath: path.resolve(process.cwd(), fixtureWorkflow ?? ''),
        ...workers(),
      });
      try {
        const handle = await pre.env.client.workflow.start(onboardingWorkflow, {
          args: [{ tenantId: TENANT, targetEmail: hrUser.email }],
          taskQueue: pre.taskQueue,
          workflowId: 'onboarding-e2e-pre-reload-after-writeback',
        });
        await expect(handle.result()).resolves.toBe(
          `Dynamic onboarding complete for ${hrUser.email}.`,
        );
        expect(getIdentityById).not.toHaveBeenCalled();
        fs.writeFileSync(PRE_PATCH_HISTORY, historyJSON(await handle.fetchHistory()));
      } finally {
        await pre.shutdown();
      }
    },
    120_000,
  );
});
