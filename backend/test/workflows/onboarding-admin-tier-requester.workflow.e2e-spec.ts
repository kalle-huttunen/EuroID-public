/**
 * Onboarding started by a person whose role may not create one of the run's admin tiers, end to
 * end on the time-skipping Temporal test server. Opt-in via TEMPORAL_E2E=1.
 *
 * Review finding 3 (2026-12-01): the check before the start (OnboardingTierCheckService) reads
 * the person's evaluation then; the workflow evaluates the person again later, so an edit or a
 * policy change in between could give the run a tier the starter may not create. The run now
 * carries who started it (`requester` in its input, a trailing optional field), and the activity
 * that gets or creates each admin identity (getOrCreateLinkedAdminIdentity, the real one here with
 * a stubbed service) refuses such a tier, not retried. The workflow's handling of a failed admin
 * account child then applies unchanged.
 *
 * Proves:
 *   - With a requester whose roles allow no TIER_0: the TIER_0 admin identity is not created, the
 *     tier is recorded with the reason (recordAdminAccountFailed), the refusal is audited once,
 *     the TIER_2 admin account and the person's own account are provisioned, and the run ends
 *     AdminAccountFailed naming the tier.
 *   - Without a requester (a run no person starts, or one started before): every tier is created,
 *     the activity is called with the three arguments it always had, the run completes.
 * The replay of histories recorded before this change: the onboarding and admin account suites'
 * fixtures (onboarding-pre-*, admin-account-provisioning-pre-*), which this change leaves as they are.
 */
import * as path from 'path';
import { WorkflowFailedError } from '@temporalio/client';
import { ApplicationFailure } from '@temporalio/common';
import { temporal } from '@temporalio/proto';
import { onboardingWorkflow } from '../../src/workflows';
import { PrivilegedAccessActivities } from '../../src/activities/privileged-access.activities';
import type { PrivilegedAccessService } from '../../src/modules/privileged-access/privileged-access.service';
import type { PamSessionStateService } from '../../src/modules/privileged-access/pam-session-state.service';
import type { PamSessionService } from '../../src/modules/privileged-access/pam-session.service';
import type { AuditService } from '../../src/modules/audit/audit.service';
import {
  createWorkflowTestHarness,
  describeTemporalE2E,
  type WorkflowTestHarness,
} from '../helpers/workflow-test-env';

const WORKFLOWS_PATH = path.resolve(__dirname, '../../src/workflows/index.ts');
const TENANT = 'tenant-a';
const user = { email: 'ada@example.com', firstName: 'Ada', lastName: 'Lovelace' };
const groupOp = { target: 'all', type: 'group', action: 'add', targetId: 'engineering' };
const adminOp = (targetId: string, adminTier: string) => ({
  type: 'role',
  action: 'add',
  target: 'entra',
  targetId,
  sourcePolicy: 'pam-policy',
  adminTier,
});
const ADMIN_OPERATIONS = [adminOp('global-admin-role', 'TIER_0'), adminOp('helpdesk', 'TIER_2')];
const TIER_0_REFUSED =
  'TIER_0 admin account not created: the onboarding run was started by a person whose roles may ' +
  'not create it. TIER_0 admin account creation requires the super-admin role. A user with that ' +
  'role can provision it.';

describeTemporalE2E('onboarding with the admin tiers its starter may create (e2e)', () => {
  let harness: WorkflowTestHarness;
  const createLinkedAdminIdentity = jest.fn();
  const auditLog = jest.fn();
  const activityCalls: unknown[][] = [];
  const provisionUserToEntra = jest.fn();
  const setProvisioningStatus = jest.fn();
  const recordAdminAccountFailed = jest.fn();
  const privileged = new PrivilegedAccessActivities(
    { createLinkedAdminIdentity } as unknown as PrivilegedAccessService,
    {} as PamSessionStateService,
    {} as PamSessionService,
    { log: auditLog } as unknown as AuditService,
  );

  beforeAll(async () => {
    harness = await createWorkflowTestHarness({
      workflowsPath: WORKFLOWS_PATH,
      taskQueue: 'provisioning-default',
      activities: {
        getActiveTargetSystems: async () => ['entra'],
        getConnectorConfig: async () => null,
        getEdgeConditions: async () => null,
        getPipelineStatus: async () => 'DEPLOYED',
        recordProvisioningOutcome: async () => undefined,
        getUserByEmail: async () => user,
        getIdentityByEmail: async () => ({ _id: 'identity-1', profile: user, provisioning: [] }),
        setProvisioningStatus: (...args: unknown[]) => setProvisioningStatus(...args),
        evaluateUser: async () => ({ operations: [groupOp], adminOperations: ADMIN_OPERATIONS }),
        getReviewExcludedTargets: async () => [],
        writebackToIdentity: async () => ({ success: true, updatedFields: [] }),
        writebackToHrSource: async () => undefined,
        recordAdminAccountFailed: (...args: unknown[]) => recordAdminAccountFailed(...args),
        // adminAccountProvisioningWorkflow: the real activity, its service stubbed
        getOrCreateLinkedAdminIdentity: (...args: unknown[]) => {
          activityCalls.push(args);
          return (
            privileged.getOrCreateLinkedAdminIdentity as (...a: unknown[]) => Promise<unknown>
          ).apply(privileged, args);
        },
        settleAdminAccountState: async () => true,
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
      ],
    });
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
    activityCalls.length = 0;
    createLinkedAdminIdentity
      .mockReset()
      .mockImplementation(async (_parent: string, tier: string) => ({
        _id: { toString: () => `admin-${tier}` },
        profile: { email: `adm-${tier}@x.test` },
      }));
    auditLog.mockReset().mockResolvedValue(undefined);
    provisionUserToEntra.mockReset().mockResolvedValue({ success: true, objectId: 'entra-1' });
    setProvisioningStatus.mockReset().mockResolvedValue(undefined);
    recordAdminAccountFailed.mockReset().mockResolvedValue(undefined);
  });

  const onboard = (workflowId: string, requester?: { actor: string; roles: string[] }) =>
    harness.env.client.workflow.start(onboardingWorkflow, {
      args: [{ tenantId: TENANT, targetEmail: user.email, ...(requester ? { requester } : {}) }],
      taskQueue: harness.taskQueue,
      workflowId,
      searchAttributes: { TenantId: [TENANT] },
    });

  it("leaves out the tier the starter's roles may not create and provisions the rest", async () => {
    const workflowId = `t-${TENANT}-onboard-connector-admin-start`;
    const requester = { actor: 'ca@corp.example', roles: ['connector-admin'] };
    const error = await (await onboard(workflowId, requester)).result().catch((e: unknown) => e);

    // TIER_0 is refused where its admin identity would be made; TIER_2 (connector-admin may) is
    expect(createLinkedAdminIdentity.mock.calls.map(([, tier]) => tier)).toEqual(['TIER_2']);
    expect(activityCalls.map((args) => [args[1], args[4]])).toEqual([
      ['TIER_0', requester],
      ['TIER_2', requester],
    ]);
    // The person's own Entra ID account and the TIER_2 admin account are provisioned
    expect(
      setProvisioningStatus.mock.calls
        .filter(([, , status]) => status === 'SYNCED')
        .map(([identityId, system]) => [identityId, system]),
    ).toEqual([
      ['admin-TIER_2', 'entra'],
      ['identity-1', 'entra'],
    ]);
    // The left-out tier is on the person's timeline with the reason, and audited once
    expect(recordAdminAccountFailed).toHaveBeenCalledTimes(1);
    expect(recordAdminAccountFailed).toHaveBeenCalledWith(
      'identity-1',
      [{ adminTier: 'TIER_0', reason: TIER_0_REFUSED }],
      TENANT,
      workflowId,
    );
    expect(auditLog).toHaveBeenCalledTimes(1);
    expect(auditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'ONBOARDING_REFUSED',
        actor: 'ca@corp.example',
        resourceId: 'identity-1',
        payload: { metadata: expect.objectContaining({ adminTier: 'TIER_0' }) },
      }),
    );
    // The run ends as any run whose admin account child failed: after the person, not retried
    expect(error).toBeInstanceOf(WorkflowFailedError);
    const cause = (error as WorkflowFailedError).cause as ApplicationFailure;
    expect(cause.type).toBe('AdminAccountFailed');
    expect(cause.message).toBe(
      `Admin accounts not provisioned for 1 of 1 people (identity identity-1: TIER_0: ${TIER_0_REFUSED})`,
    );
  }, 60_000);

  it('creates every tier for a run without a requester, calling the activity as before', async () => {
    const handle = await onboard(`t-${TENANT}-onboard-system-start`);

    await expect(handle.result()).resolves.toBe(`Dynamic onboarding complete for ${user.email}.`);
    expect(createLinkedAdminIdentity.mock.calls.map(([, tier]) => tier)).toEqual([
      'TIER_0',
      'TIER_2',
    ]);
    // The three arguments every run before this change passed
    expect(activityCalls).toEqual([
      ['identity-1', 'TIER_0', TENANT],
      ['identity-1', 'TIER_2', TENANT],
    ]);
    expect(recordAdminAccountFailed).not.toHaveBeenCalled();
    expect(auditLog).not.toHaveBeenCalled();
  }, 60_000);
});
