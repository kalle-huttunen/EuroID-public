/**
 * reconcileBatchWorkflow and linked admin identities, on the time-skipping Temporal test server,
 * with the real detectUserDrift and correctDrift (ReconciliationActivities over mocked connectors
 * and stores). Opt-in via TEMPORAL_E2E=1.
 *
 * Privileged access owns a linked admin identity's target accounts: a session enables them, its
 * end disables them, and they exist because its provisioning made them. An auto-correcting run
 * (POST /reconciliation/start-daily with autoCorrect) created a missing one, provisioned one again
 * on a display name drift, and disabled one a session had enabled before the session recorded the
 * admin profile ACTIVE. The workflow is unchanged: detection marks such drifts as managed by
 * privileged access and not correctable, the shape the batch already leaves alone.
 *
 * Proves, in one batch with autoCorrect on for every type the activities can correct:
 *   - The admin identity's drifts are reported with managedBy and nothing is done to its account.
 *   - An ordinary leaver's still enabled account is disabled as before.
 */
import * as path from 'path';
import { reconcileBatchWorkflow } from '../../src/workflows/reconcile-batch.workflow';
import { DriftType, type ReconciliationConfig } from '../../src/workflows/workflow-types';
import { ReconciliationActivities } from '../../src/activities/reconciliation.activities';
import {
  createWorkflowTestHarness,
  describeTemporalE2E,
  type WorkflowTestHarness,
} from '../helpers/workflow-test-env';

const WORKFLOWS_PATH = path.resolve(__dirname, '../../src/workflows/reconcile-batch.workflow.ts');

const TENANT = 'tenant-a';
/** In a session that is still being opened: its accounts enabled, its profile not ACTIVE yet. */
const admin = {
  _id: '64b7f0c2a1b2c3d4e5f60011',
  email: 'adm-ada.lovelace@corp.example',
  status: 'PENDING',
  displayName: 'Adm Ada Lovelace',
  employmentType: 'ADMIN_ACCOUNT',
  sourceSystem: 'euroid-pam',
};
const leaver = {
  _id: '64b7f0c2a1b2c3d4e5f60012',
  email: 'grace@corp.example',
  status: 'TERMINATED',
  displayName: 'Grace Hopper',
};

const config: ReconciliationConfig = {
  tenantId: TENANT,
  targetSystems: ['entra-id'],
  autoCorrect: true,
  autoCorrectTypes: [
    DriftType.MISSING_USER,
    DriftType.FIELD_MISMATCH,
    DriftType.STATUS_MISMATCH,
  ],
  requireApprovalForDeletes: false,
  notifyOnDrift: false,
  maxDriftsBeforeAlert: 0,
  criticalDriftAlertThreshold: 0,
};

describeTemporalE2E('reconcileBatchWorkflow leaves linked admin accounts alone (e2e)', () => {
  let harness: WorkflowTestHarness;
  const entraActivities = {
    provisionUserToEntra: jest.fn(),
    enableEntraUser: jest.fn(),
    disableEntraUser: jest.fn(),
  };
  const recordDetection = jest.fn();

  beforeAll(async () => {
    const stored = new Map<string, Record<string, unknown>>([
      [admin._id, admin],
      [leaver._id, leaver],
    ]);
    const identityService = {
      findUserForReconciliation: async (id: string) => stored.get(id) ?? null,
      isLinkedAdminIdentityById: async () => false,
    };
    const entraService = {
      // Both accounts enabled; only the admin account's display name differs from the hub's
      getUserByEmail: async (email: string) => ({
        id: `entra-${email}`,
        mail: email,
        displayName: email === admin.email ? 'Someone Else' : leaver.displayName,
        accountEnabled: true,
      }),
    };
    const activities = new ReconciliationActivities(
      identityService as never,
      entraActivities as never,
      entraService as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      { recordDetection, closeCorrectedDrift: async () => undefined } as never,
      { emit: () => undefined } as never,
      {} as never,
    );
    harness = await createWorkflowTestHarness({
      workflowsPath: WORKFLOWS_PATH,
      activities: {
        fetchHubUsersPage: async () => ({ users: [admin, leaver], nextPageToken: null }),
        detectUserDrift: (...args: unknown[]) =>
          activities.detectUserDrift(
            ...(args as Parameters<ReconciliationActivities['detectUserDrift']>),
          ),
        correctDrift: (...args: unknown[]) =>
          activities.correctDrift(...(args as Parameters<ReconciliationActivities['correctDrift']>)),
      },
    });
  }, 120_000);

  afterAll(async () => {
    await harness?.shutdown();
  }, 30_000);

  beforeEach(() => {
    entraActivities.provisionUserToEntra.mockReset().mockResolvedValue({ success: true });
    entraActivities.enableEntraUser.mockReset().mockResolvedValue(true);
    entraActivities.disableEntraUser.mockReset().mockResolvedValue(true);
    recordDetection.mockReset().mockResolvedValue([]);
  });

  it("reports the admin account's drifts as privileged access's and corrects only the leaver", async () => {
    const result = await harness.env.client.workflow.execute(reconcileBatchWorkflow, {
      args: [{ config, skip: 0, limit: 2, batchIndex: 0 }],
      taskQueue: harness.taskQueue,
      workflowId: 'batch-e2e-linked-admin',
    });

    const adminDrifts = result.drifts.find((d) => d.email === admin.email)?.drifts ?? [];
    expect(adminDrifts.map((d) => [d.driftType, d.autoCorrect, d.managedBy])).toEqual([
      [DriftType.FIELD_MISMATCH, false, 'privileged-access'],
      [DriftType.STATUS_MISMATCH, false, 'privileged-access'],
    ]);
    // Nothing reached the admin account; the leaver's account was disabled
    expect(entraActivities.provisionUserToEntra).not.toHaveBeenCalled();
    expect(entraActivities.enableEntraUser).not.toHaveBeenCalled();
    expect(entraActivities.disableEntraUser.mock.calls).toEqual([[leaver.email, TENANT]]);
    expect(result.corrections).toEqual([
      expect.objectContaining({ system: 'entra-id', action: 'DISABLE', success: true }),
    ]);
    // The stored drifts carry the mark the drift list shows
    const adminRecord = recordDetection.mock.calls.find(
      ([scope]) => scope.identityId === admin._id,
    );
    expect(adminRecord?.[1]).toEqual([
      expect.objectContaining({ type: 'FIELD_MISMATCH', managedBy: 'privileged-access' }),
      expect.objectContaining({ type: 'STATUS_MISMATCH', managedBy: 'privileged-access' }),
    ]);
  }, 60_000);
});
