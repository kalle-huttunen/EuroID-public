/**
 * The mover workflow's linked admin step (patch mover:linked-admin-access) on the time-skipping
 * Temporal test server with mocked activities. Opt-in via TEMPORAL_E2E=1.
 *
 * Proves, for runs started now:
 *   - The run plans the privileged side of the move (planLinkedAdminChange), removes what the
 *     plan names from each linked admin account through removeLinkedAdminAccess on the
 *     connector's own queue (removals only), records the results (recordLinkedAdminOutcome), and
 *     only then changes the person's own systems. The outcome's `removed` counts both sides.
 *   - What the current profile newly justifies is recorded and never granted: no add, no account.
 *   - A failed privileged removal is recorded, the other accounts and the person's own systems
 *     are still changed, and the run fails (type LinkedAdminAccessNotRemoved) without advancing
 *     the access baseline; when the person's own change fails too, the failure names both.
 *   - An account the target says it does not have is recorded as gone and does not fail the run.
 *   - A planner that fails on every attempt fails the run before any target is changed.
 *   - Planned no-account and not-supported results call no connector.
 *   - A run without privileged change records nothing more, and a run stopped by the pipeline
 *     guard asks nothing about admin accounts.
 *   - The history carries ids only, no email.
 *   - A history recorded before mover:linked-admin-access replays.
 *
 * Fixture (from backend/): test/fixtures/mover-pre-linked-admin-access.history.json, a run with
 * the spec's default delta recorded from the workflow before mover:linked-admin-access (it holds
 * the marker of mover:provisioned-by-system-key) with:
 *   TEMPORAL_E2E=1 MOVER_LINKED_ADMIN_FIXTURE_WORKFLOW=src/workflows/mover.workflow.ts \
 *     npx jest -c test/jest-e2e.json mover-linked-admin -t 'records the pre-linked-admin-access fixture'
 */
import * as fs from 'fs';
import * as path from 'path';
import { Worker } from '@temporalio/worker';
import { WorkflowFailedError } from '@temporalio/client';
import { ApplicationFailure } from '@temporalio/common';
import { QUEUE_NAMES } from '../../src/infrastructure/temporal/task-queue.config';
import { computeEntitlementDelta } from '../../src/shared/utils/entitlement-delta';
import { appliedAttributes } from '../../src/shared/utils/access-baseline';
import type {
  MoverEvaluation,
  MoverLinkedAdminPlan,
  MoverLinkedAdminTier,
  MoverOutcome,
} from '../../src/shared/types/mover';
import type { MoverWorkflowInput } from '../../src/workflows/mover.workflow';
import { historyJSON } from '../helpers/history-json';
import { historyText } from '../helpers/history-text';
import {
  createWorkflowTestHarness,
  describeTemporalE2E,
  type WorkflowTestHarness,
} from '../helpers/workflow-test-env';

const WORKFLOWS_PATH = path.resolve(__dirname, '../../src/workflows/mover.workflow.ts');
const PRE_LINKED_ADMIN = path.resolve(
  __dirname,
  '../fixtures/mover-pre-linked-admin-access.history.json',
);
const TENANT = 'tenant-a';
const ADMIN = 'adm-1';

type Op = { type: string; action: string; target: string; targetId: string };
const grant = (target: string, targetId: string, type = 'group'): Op => ({
  type,
  action: 'add',
  target,
  targetId,
});

/** The person's own policies: Sales gets an Entra ID group, Engineering another and an AD group. */
function policyOps(profile: { departmentName?: string }): Op[] {
  if (profile.departmentName === 'Sales') return [grant('entra-id', 'g-sales')];
  if (profile.departmentName === 'Engineering') {
    return [grant('entra-id', 'g-eng'), grant('ad', 'ad-eng')];
  }
  return [];
}

const PROFILE = {
  email: 'ada@acme.test',
  firstName: 'Ada',
  lastName: 'Lovelace',
  departmentName: 'Engineering',
  status: 'ACTIVE',
};

/** What the previous profile's policies granted the TIER_1 admin account and no longer grant. */
const ROLE = grant('entra-id', 'role-global-admin', 'role');
const AD_ADMINS = grant('ad', 'ad-admins');
const tier = (over: Partial<MoverLinkedAdminTier> = {}): MoverLinkedAdminTier => ({
  adminTier: 'TIER_1',
  adminIdentityId: ADMIN,
  provisionedSystems: ['entra', 'ad'],
  toRemove: [ROLE, AD_ADMINS],
  notGranted: [],
  justified: 1,
  ...over,
});
let adminPlan: MoverLinkedAdminPlan = { tiers: [tier()] };

const defaultActivities = {
  getPipelineStatus: jest.fn(async () => 'DEPLOYED'),
  evaluateMoverChange: jest.fn(
    async (
      identityId: string,
      changedFields: string[],
      previousAttributes: Record<string, unknown>,
    ): Promise<MoverEvaluation | null> => {
      if (identityId !== 'id-1') return null;
      const now = policyOps(PROFILE);
      const before = policyOps({ ...PROFILE, ...previousAttributes });
      const delta = computeEntitlementDelta(before, now);
      return {
        applied: appliedAttributes(PROFILE, changedFields),
        toAdd: delta.toAdd,
        toRemove: delta.toRemove,
        operationCounts: { before: before.length, after: now.length },
        provisionedSystems: ['entra', 'ad'],
      };
    },
  ),
  getActiveTargetSystems: jest.fn(async () => ['entra', 'ad', 'github']),
  setProvisioningStatus: jest.fn(async (..._args: unknown[]) => undefined),
  recordMoverOutcome: jest.fn(async (..._args: unknown[]) => undefined),
  planLinkedAdminChange: jest.fn(async (..._args: unknown[]) => adminPlan),
  recordLinkedAdminOutcome: jest.fn(async (..._args: unknown[]) => undefined),
};
const connectorActivities = () => ({
  applyMoverAccess: jest.fn(async (..._args: unknown[]) => ({ changed: 1, unchanged: 0 })),
  removeLinkedAdminAccess: jest.fn(
    async (..._args: unknown[]): Promise<object> => ({ changed: 1, unchanged: 0 }),
  ),
});
const entra = connectorActivities();
const ad = connectorActivities();
const okta = connectorActivities();
const scim = connectorActivities();

const input = (over: Partial<MoverWorkflowInput> = {}): MoverWorkflowInput => ({
  identityId: 'id-1',
  tenantId: TENANT,
  changedFields: ['departmentName'],
  previousAttributes: { departmentName: 'Sales' },
  trigger: 're-evaluate',
  ...over,
});

const asActivities = (a: object) => a as unknown as Record<string, (...args: unknown[]) => unknown>;
const queueWorkers = () => [
  { taskQueue: QUEUE_NAMES['entra'], activities: asActivities(entra) },
  { taskQueue: QUEUE_NAMES['ad'], activities: asActivities(ad) },
  { taskQueue: QUEUE_NAMES['okta'], activities: asActivities(okta) },
  { taskQueue: QUEUE_NAMES['scim'], activities: asActivities(scim) },
];

const removal = (targetId: string, type = 'group') => ({ type, action: 'remove', targetId });

describeTemporalE2E('mover workflow and linked admin accounts (e2e)', () => {
  let harness: WorkflowTestHarness;
  let runs = 0;

  async function start(args: MoverWorkflowInput, h: WorkflowTestHarness = harness) {
    return h.env.client.workflow.start('moverWorkflow', {
      taskQueue: h.taskQueue,
      workflowId: `t-${TENANT}-mover-linked-admin-${++runs}`,
      args: [args],
    });
  }

  /** The (outcome, applied) recordMoverOutcome got. */
  function recorded(): [MoverOutcome, Record<string, unknown> | undefined] {
    expect(defaultActivities.recordMoverOutcome).toHaveBeenCalledTimes(1);
    return defaultActivities.recordMoverOutcome.mock.calls[0] as unknown as [
      MoverOutcome,
      Record<string, unknown> | undefined,
    ];
  }

  /** The results recordLinkedAdminOutcome got. */
  function adminResults(): unknown[] {
    expect(defaultActivities.recordLinkedAdminOutcome).toHaveBeenCalledTimes(1);
    return defaultActivities.recordLinkedAdminOutcome.mock.calls[0][1] as unknown[];
  }

  /** The failure type and message the run ended with. */
  async function failureOf(result: Promise<unknown>): Promise<{ type?: string; message: string }> {
    const err = await result.then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(WorkflowFailedError);
    const cause = (err as WorkflowFailedError).cause as ApplicationFailure;
    return { type: cause.type ?? undefined, message: cause.message };
  }

  const removers = () => [entra, ad, okta, scim].map((c) => c.removeLinkedAdminAccess);
  const appliers = () => [entra, ad, okta, scim].map((c) => c.applyMoverAccess);

  beforeAll(async () => {
    harness = await createWorkflowTestHarness({
      workflowsPath: WORKFLOWS_PATH,
      activities: asActivities(defaultActivities),
      queueWorkers: queueWorkers(),
    });
  }, 120_000);

  afterAll(async () => {
    await harness?.shutdown();
  });

  beforeEach(() => {
    for (const fn of [
      ...Object.values(defaultActivities),
      ...[entra, ad, okta, scim].flatMap((c) => Object.values(c)),
    ]) {
      fn.mockClear();
    }
    defaultActivities.getPipelineStatus.mockImplementation(async () => 'DEPLOYED');
    defaultActivities.planLinkedAdminChange.mockImplementation(async () => adminPlan);
    for (const c of [entra, ad, okta, scim]) {
      c.applyMoverAccess.mockImplementation(async () => ({ changed: 1, unchanged: 0 }));
      c.removeLinkedAdminAccess.mockImplementation(async () => ({ changed: 1, unchanged: 0 }));
    }
    adminPlan = { tiers: [tier()] };
  });

  it("removes privileged access on each connector's queue before it changes the person's own systems", async () => {
    const handle = await start(input());
    await expect(handle.result()).resolves.toBe('Mover complete for id-1: +2 add, -3 remove.');

    expect(defaultActivities.planLinkedAdminChange).toHaveBeenCalledWith(
      'id-1',
      { departmentName: 'Sales' },
      TENANT,
      handle.workflowId,
    );
    const task = (connector: string, operations: object[]) => [
      { identityId: 'id-1', adminIdentityId: ADMIN, connector, operations },
      TENANT,
      handle.workflowId,
    ];
    expect(entra.removeLinkedAdminAccess.mock.calls).toEqual([
      task('entra', [removal('role-global-admin', 'role')]),
    ]);
    expect(ad.removeLinkedAdminAccess.mock.calls).toEqual([task('ad', [removal('ad-admins')])]);
    expect(okta.removeLinkedAdminAccess).not.toHaveBeenCalled();
    expect(scim.removeLinkedAdminAccess).not.toHaveBeenCalled();

    expect(adminResults()).toEqual([
      {
        adminTier: 'TIER_1',
        adminIdentityId: ADMIN,
        systems: [
          { system: 'entra', outcome: 'updated', added: [], removed: ['role-global-admin'] },
          { system: 'ad', outcome: 'updated', added: [], removed: ['ad-admins'] },
        ],
        notGranted: [],
        unjustified: false,
      },
    ]);
    expect(defaultActivities.recordLinkedAdminOutcome.mock.calls[0].slice(2)).toEqual([
      { workflowId: handle.workflowId, runId: expect.any(String), trigger: 're-evaluate' },
      TENANT,
      handle.workflowId,
    ]);

    const firstApply = Math.min(...appliers().flatMap((fn) => fn.mock.invocationCallOrder));
    const privileged = [
      ...removers().flatMap((fn) => fn.mock.invocationCallOrder),
      ...defaultActivities.recordLinkedAdminOutcome.mock.invocationCallOrder,
    ];
    expect(privileged).toHaveLength(3);
    expect(Number.isFinite(firstApply)).toBe(true);
    for (const order of privileged) expect(order).toBeLessThan(firstApply);

    const [outcome, applied] = recorded();
    expect(outcome).toMatchObject({ status: 'completed', added: 2, removed: 3 });
    expect(applied).toEqual({ departmentName: 'Engineering' });
  }, 60_000);

  it('sends no add for an admin account and creates none: what the profile newly justifies is recorded', async () => {
    const notGranted = [grant('entra-id', 'role-privileged-auth-admin', 'role')];
    adminPlan = {
      tiers: [
        { adminTier: 'TIER_0', provisionedSystems: [], toRemove: [], notGranted, justified: 1 },
      ],
    };

    const handle = await start(input());
    await expect(handle.result()).resolves.toBe('Mover complete for id-1: +2 add, -1 remove.');

    for (const fn of removers()) expect(fn).not.toHaveBeenCalled();
    expect(adminResults()).toEqual([
      { adminTier: 'TIER_0', systems: [], notGranted, unjustified: false },
    ]);
    const [outcome, applied] = recorded();
    expect(outcome.status).toBe('completed');
    expect(applied).toEqual({ departmentName: 'Engineering' });
  }, 60_000);

  it("a run that changes nothing on the person's own accounts still removes privileged access and completes", async () => {
    adminPlan = {
      tiers: [tier({ provisionedSystems: ['entra'], toRemove: [ROLE], justified: 0 })],
    };

    const handle = await start(input({ previousAttributes: { departmentName: 'Engineering' } }));
    await expect(handle.result()).resolves.toBe('Mover complete for id-1: +0 add, -1 remove.');

    expect(entra.removeLinkedAdminAccess).toHaveBeenCalledTimes(1);
    for (const fn of appliers()) expect(fn).not.toHaveBeenCalled();
    expect(adminResults()).toEqual([
      {
        adminTier: 'TIER_1',
        adminIdentityId: ADMIN,
        systems: [
          { system: 'entra', outcome: 'updated', added: [], removed: ['role-global-admin'] },
        ],
        notGranted: [],
        unjustified: true,
      },
    ]);
    const [outcome, applied] = recorded();
    expect(outcome).toMatchObject({ status: 'completed', added: 0, removed: 1 });
    expect(applied).toEqual({ departmentName: 'Engineering' });
  }, 60_000);

  it("a failed privileged removal is recorded, the other accounts and the person's own systems are still changed, and the run fails without advancing the baseline", async () => {
    const reason = 'entra: Graph refused the change (HTTP 403)';
    entra.removeLinkedAdminAccess.mockImplementation(async () => {
      throw ApplicationFailure.nonRetryable(reason, 'DeprovisionRejected');
    });

    const handle = await start(input());
    const failure = await failureOf(handle.result());

    expect(ad.removeLinkedAdminAccess).toHaveBeenCalledTimes(1);
    expect(entra.applyMoverAccess).toHaveBeenCalledTimes(1);
    expect(ad.applyMoverAccess).toHaveBeenCalledTimes(1);
    expect(adminResults()).toEqual([
      expect.objectContaining({
        systems: [
          {
            system: 'entra',
            outcome: 'failed',
            added: [],
            removed: ['role-global-admin'],
            reason,
          },
          { system: 'ad', outcome: 'updated', added: [], removed: ['ad-admins'] },
        ],
      }),
    ]);
    expect(failure.type).toBe('LinkedAdminAccessNotRemoved');
    const [outcome, applied] = recorded();
    expect(outcome.status).toBe('failed');
    expect(outcome.reason).toMatch(/^Privileged access not removed/);
    expect(outcome.reason).toContain(reason);
    expect(applied).toBeUndefined();
  }, 60_000);

  it("a privileged removal and the person's own change both fail: the run's failure names both", async () => {
    const adminReason = 'entra: Graph refused the role removal (HTTP 403)';
    const ownReason = 'entra: Graph refused the group change (HTTP 403)';
    entra.removeLinkedAdminAccess.mockImplementation(async () => {
      throw ApplicationFailure.nonRetryable(adminReason, 'DeprovisionRejected');
    });
    entra.applyMoverAccess.mockImplementation(async () => {
      throw ApplicationFailure.nonRetryable(ownReason, 'DeprovisionRejected');
    });

    const handle = await start(input());
    const failure = await failureOf(handle.result());

    expect(defaultActivities.recordLinkedAdminOutcome.mock.invocationCallOrder[0]).toBeLessThan(
      entra.applyMoverAccess.mock.invocationCallOrder[0],
    );
    expect(adminResults()).toEqual([
      expect.objectContaining({
        systems: expect.arrayContaining([
          expect.objectContaining({ system: 'entra', outcome: 'failed', reason: adminReason }),
        ]),
      }),
    ]);
    expect(defaultActivities.setProvisioningStatus).toHaveBeenCalledWith(
      'id-1',
      'entra',
      'ERROR',
      ownReason,
      TENANT,
      undefined,
      undefined,
      handle.workflowId,
    );
    expect(failure.type).toBe('LinkedAdminAccessNotRemoved');
    const [outcome, applied] = recorded();
    expect(outcome.status).toBe('failed');
    expect(outcome.reason).toMatch(/^Privileged access not removed, and the change in /);
    expect(outcome.reason).toContain(adminReason);
    expect(outcome.reason).toContain(ownReason);
    expect(applied).toBeUndefined();
  }, 60_000);

  it('an account the target says does not exist is recorded as gone and does not fail the run', async () => {
    const gone = 'Entra ID answers that no account exists for this admin identity.';
    entra.removeLinkedAdminAccess.mockImplementation(async () => ({
      changed: 0,
      unchanged: 0,
      accountGone: gone,
    }));

    const handle = await start(input());
    await expect(handle.result()).resolves.toBe('Mover complete for id-1: +2 add, -3 remove.');

    expect(ad.removeLinkedAdminAccess).toHaveBeenCalledTimes(1);
    expect(adminResults()).toEqual([
      expect.objectContaining({
        systems: [
          {
            system: 'entra',
            outcome: 'no-account',
            added: [],
            removed: ['role-global-admin'],
            reason: gone,
            accountGone: true,
          },
          { system: 'ad', outcome: 'updated', added: [], removed: ['ad-admins'] },
        ],
      }),
    ]);
    const [outcome, applied] = recorded();
    expect(outcome.status).toBe('completed');
    expect(applied).toEqual({ departmentName: 'Engineering' });
  }, 60_000);

  it('a planner that fails on every attempt fails the run after five attempts, before any target is changed', async () => {
    defaultActivities.planLinkedAdminChange.mockImplementation(async () => {
      throw new Error('the planner cannot read the policies');
    });

    const handle = await start(input());
    await failureOf(handle.result());

    expect(defaultActivities.planLinkedAdminChange).toHaveBeenCalledTimes(5);
    for (const fn of [...removers(), ...appliers()]) expect(fn).not.toHaveBeenCalled();
    expect(defaultActivities.recordLinkedAdminOutcome).not.toHaveBeenCalled();
    const [outcome, applied] = recorded();
    expect(outcome.status).toBe('failed');
    expect(applied).toBeUndefined();
  }, 60_000);

  it('reports a planned no-account and a not-supported result without calling a connector and without failing the run', async () => {
    adminPlan = {
      tiers: [
        // No admin identity of the tier
        {
          adminTier: 'TIER_0',
          provisionedSystems: [],
          toRemove: [grant('entra-id', 'role-t0', 'role')],
          notGranted: [],
          justified: 0,
        },
        // Not provisioned to AD; a GitHub team no connector removes
        tier({
          provisionedSystems: ['entra'],
          toRemove: [AD_ADMINS, grant('github', 'gh-admins')],
        }),
      ],
    };

    const handle = await start(input());
    // The TIER_0 tier has no admin identity: its planned removal is no removal and not counted
    await expect(handle.result()).resolves.toBe('Mover complete for id-1: +2 add, -3 remove.');

    for (const fn of removers()) expect(fn).not.toHaveBeenCalled();
    expect(adminResults()).toEqual([
      {
        adminTier: 'TIER_0',
        systems: [
          {
            system: 'entra',
            outcome: 'no-account',
            added: [],
            removed: ['role-t0'],
            reason: 'The person has no live TIER_0 admin account.',
          },
        ],
        notGranted: [],
        unjustified: false,
      },
      {
        adminTier: 'TIER_1',
        adminIdentityId: ADMIN,
        systems: [
          {
            system: 'ad',
            outcome: 'no-account',
            added: [],
            removed: ['ad-admins'],
            reason: 'The admin account is not provisioned to this system.',
          },
          {
            system: 'github',
            outcome: 'not-supported',
            added: [],
            removed: ['gh-admins'],
            reason:
              'The mover removes groups, directory roles and licenses in Entra ID and groups in ' +
              'Active Directory, Okta and SCIM, nothing else.',
          },
        ],
        notGranted: [],
        unjustified: false,
      },
    ]);
    expect(recorded()[0].status).toBe('completed');
  }, 60_000);

  it('a cancellation during the removals still records what was removed and what was attempted, then cancels the run', async () => {
    let release: () => void = () => undefined;
    let started: () => void = () => undefined;
    const removing = new Promise<void>((resolve) => (started = resolve));
    ad.removeLinkedAdminAccess.mockImplementation(async () => {
      started();
      await new Promise<void>((resolve) => (release = resolve));
      return { changed: 1, unchanged: 0 };
    });

    const handle = await start(input());
    await removing;
    await handle.cancel();

    await expect(handle.result()).rejects.toBeInstanceOf(WorkflowFailedError);
    release();
    expect(entra.removeLinkedAdminAccess).toHaveBeenCalledTimes(1);
    expect(adminResults()).toEqual([
      {
        adminTier: 'TIER_1',
        adminIdentityId: ADMIN,
        systems: [
          { system: 'entra', outcome: 'updated', added: [], removed: ['role-global-admin'] },
          {
            system: 'ad',
            outcome: 'failed',
            added: [],
            removed: ['ad-admins'],
            reason:
              'The mover run was cancelled while this removal ran: it may or may not have been ' +
              'made in the target.',
          },
        ],
        notGranted: [],
        unjustified: false,
      },
    ]);
    for (const fn of appliers()) expect(fn).not.toHaveBeenCalled();
  }, 60_000);

  it('a run without privileged change records no linked admin outcome', async () => {
    adminPlan = { tiers: [] };

    const handle = await start(input());
    await expect(handle.result()).resolves.toBe('Mover complete for id-1: +2 add, -1 remove.');

    expect(defaultActivities.planLinkedAdminChange).toHaveBeenCalledTimes(1);
    expect(defaultActivities.recordLinkedAdminOutcome).not.toHaveBeenCalled();
    for (const fn of removers()) expect(fn).not.toHaveBeenCalled();
    expect(recorded()[0]).toMatchObject({ status: 'completed', added: 2, removed: 1 });
  }, 60_000);

  it('asks nothing about admin accounts while the pipeline is not deployed', async () => {
    defaultActivities.getPipelineStatus.mockImplementation(async () => 'PAUSED');

    const handle = await start(input());
    await expect(handle.result()).resolves.toBe('Mover skipped: pipeline PAUSED');

    expect(defaultActivities.planLinkedAdminChange).not.toHaveBeenCalled();
    expect(defaultActivities.recordLinkedAdminOutcome).not.toHaveBeenCalled();
  }, 60_000);

  it('keeps emails and names out of the history', async () => {
    const handle = await start(input());
    await handle.result();

    const parts = historyText(await handle.fetchHistory());
    // The payloads (JSON) the workflow wrote; the worker identity (pid@host) and the SDK's
    // build id carry an @ of their own
    const payloads = parts.filter((p) => /^[[{"]/.test(p)).join('\n');
    expect(payloads).toContain(ADMIN);
    expect(payloads).not.toContain('@');
    const text = parts.join('\n');
    for (const personal of ['ada@acme.test', 'Ada', 'Lovelace']) {
      expect(text).not.toContain(personal);
    }
  }, 60_000);

  it('replays a history recorded before mover:linked-admin-access', async () => {
    const history = JSON.parse(fs.readFileSync(PRE_LINKED_ADMIN, 'utf8'));
    await expect(
      Worker.runReplayHistory({ workflowsPath: WORKFLOWS_PATH }, history),
    ).resolves.toBeUndefined();
  }, 60_000);

  const preWorkflow = process.env.MOVER_LINKED_ADMIN_FIXTURE_WORKFLOW;
  (preWorkflow ? it : it.skip)(
    'records the pre-linked-admin-access fixture (MOVER_LINKED_ADMIN_FIXTURE_WORKFLOW = the pre-patch workflow)',
    async () => {
      const pre = await createWorkflowTestHarness({
        workflowsPath: path.resolve(process.cwd(), preWorkflow ?? ''),
        activities: asActivities(defaultActivities),
        queueWorkers: queueWorkers(),
      });
      try {
        const handle = await start(input(), pre);
        await handle.result();
        fs.writeFileSync(PRE_LINKED_ADMIN, historyJSON(await handle.fetchHistory()));
      } finally {
        await pre.shutdown();
      }
    },
    120_000,
  );
});
