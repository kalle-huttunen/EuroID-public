/**
 * The default-queue activities of a mover run's linked admin step: the planner reads the person
 * by id in the activity's tenant and builds both sides as evaluateMoverChange does; the record
 * puts each privileged result on the timelines and in the audit log (D8 of the plan), each entry
 * under an event id of its own, with identity ids and no email.
 */
import { requestContext } from '@infrastructure/middleware/correlation.middleware';
import type { MoverLinkedAdminResult } from '@shared/types/mover';
import type { AuditService, LogAuditEvent } from '../modules/audit/audit.service';
import type { IdentityService } from '../modules/identity/identity.service';
import type { RecordEventDto, UserEventService } from '../modules/identity/user-event.service';
import type { LinkedAdminChangeService } from '../modules/mover/linked-admin-change.service';
import { accountGoneReason } from '../modules/mover/linked-admin-access.service';
import { linkedAdminSteps } from '@shared/utils/linked-admin-delta';
import { MoverLinkedAdminActivities } from './mover-linked-admin.activities';

const TENANT = 'tenant-a';
const RUN = { workflowId: 'mover-id-1', runId: 'run-1', trigger: 'hr-sync' as const };

function setup() {
  const tenants: string[] = [];
  const identityDoc = {
    _id: 'id-1',
    profile: { email: 'ada@acme.test', departmentName: 'Sales' },
    accessBaseline: {
      attributes: { departmentName: 'Finance' },
      recordedAt: '2026-11-20T08:00:00.000Z',
      recordedBy: 'mover',
    },
  };
  const identityService = {
    findIdentityById: jest.fn(async () => {
      tenants.push(requestContext.getStore()?.tenantId ?? '');
      return identityDoc as unknown;
    }),
    buildProfileWithContractsForPolicy: jest.fn(async () => ({
      email: 'ada@acme.test',
      departmentName: 'Sales',
    })),
  };
  const planner = { plan: jest.fn(async () => ({ tiers: [] })) };
  const timeline: RecordEventDto[] = [];
  const userEvents = { recordEvent: jest.fn(async (dto: RecordEventDto) => timeline.push(dto)) };
  const audits: LogAuditEvent[] = [];
  const audit = { log: jest.fn(async (event: LogAuditEvent) => audits.push(event)) };
  const activities = new MoverLinkedAdminActivities(
    identityService as unknown as IdentityService,
    planner as unknown as LinkedAdminChangeService,
    userEvents as unknown as UserEventService,
    audit as unknown as AuditService,
  );
  return { activities, identityService, planner, timeline, audits, tenants, identityDoc };
}

const result = (over: Partial<MoverLinkedAdminResult> = {}): MoverLinkedAdminResult => ({
  adminTier: 'TIER_1',
  adminIdentityId: 'admin-1',
  systems: [],
  notGranted: [],
  unjustified: false,
  ...over,
});
const updated = (system: string, removed: string[]) => ({
  system,
  outcome: 'updated' as const,
  added: [],
  removed,
});

describe('MoverLinkedAdminActivities.planLinkedAdminChange', () => {
  it('plans in the tenant it is given, with the profile and the previous side evaluateMoverChange uses', async () => {
    const { activities, planner, tenants, identityDoc } = setup();

    await activities.planLinkedAdminChange('id-1', { departmentName: 'Finance' }, TENANT, 'corr-1');

    expect(tenants).toEqual([TENANT]);
    expect(planner.plan).toHaveBeenCalledWith({
      identity: identityDoc,
      now: { email: 'ada@acme.test', departmentName: 'Sales' },
      before: { email: 'ada@acme.test', departmentName: 'Finance' },
      baselineAt: new Date('2026-11-20T08:00:00.000Z'),
      tenantId: TENANT,
    });
  });

  it('answers no tier for an identity that is gone', async () => {
    const { activities, identityService, planner } = setup();
    identityService.findIdentityById.mockResolvedValue(null);

    await expect(activities.planLinkedAdminChange('id-1', {}, TENANT)).resolves.toEqual({
      tiers: [],
    });
    expect(planner.plan).not.toHaveBeenCalled();
  });

  it('refuses an empty tenant id', async () => {
    const { activities, identityService, timeline } = setup();
    await expect(activities.planLinkedAdminChange('id-1', {}, '')).rejects.toThrow(
      'tenantId is required',
    );
    await expect(activities.recordLinkedAdminOutcome('id-1', [result()], RUN, '')).rejects.toThrow(
      'tenantId is required',
    );
    expect(identityService.findIdentityById).not.toHaveBeenCalled();
    expect(timeline).toEqual([]);
  });
});

describe('MoverLinkedAdminActivities.recordLinkedAdminOutcome', () => {
  it('records a removal as PRIVILEGED_ACCESS_REMOVED under the admin identity, with the person, the tier, the system, the entitlements and the workflow id', async () => {
    const { activities, timeline, audits } = setup();

    await activities.recordLinkedAdminOutcome(
      'id-1',
      [result({ systems: [updated('entra', ['Finance Admins', 'role-ga'])] })],
      RUN,
      TENANT,
    );

    expect(timeline[0]).toMatchObject({
      userId: 'id-1',
      type: 'USER_PROVISIONED',
      severity: 'success',
      title: 'Privileged access removed: entra',
      description: 'TIER_1 admin account (identity admin-1): removed Finance Admins, role-ga',
      actor: 'mover-workflow',
      targetSystem: 'entra',
      metadata: {
        workflow: 'mover',
        workflowId: 'mover-id-1',
        adminTier: 'TIER_1',
        adminIdentityId: 'admin-1',
      },
    });
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      action: 'PRIVILEGED_ACCESS_REMOVED',
      severity: 'info',
      actor: 'mover-workflow',
      resourceType: 'identity',
      resourceId: 'admin-1',
      targetSystem: 'entra',
      tenantId: TENANT,
      payload: {
        metadata: {
          parentIdentityId: 'id-1',
          adminIdentityId: 'admin-1',
          adminTier: 'TIER_1',
          entitlementIds: ['Finance Admins', 'role-ga'],
          workflowId: 'mover-id-1',
          runId: 'run-1',
          trigger: 'hr-sync',
        },
      },
    });
    expect(audits[0].description).toContain('mover-id-1');
  });

  it("puts a removal on the admin identity's own timeline too", async () => {
    const { activities, timeline } = setup();

    await activities.recordLinkedAdminOutcome(
      'id-1',
      [result({ systems: [updated('ad', ['CN=Payables Admins,OU=Groups,DC=acme,DC=test'])] })],
      RUN,
      TENANT,
    );

    expect(timeline.map((e) => [e.userId, e.title])).toEqual([
      ['id-1', 'Privileged access removed: ad'],
      ['admin-1', 'Privileged access removed: ad'],
    ]);
  });

  it('records a failed removal as an error and an unsupported one as a warning, both PRIVILEGED_ACCESS_NOT_REMOVED, with the reason and no email', async () => {
    const { activities, timeline, audits } = setup();

    await activities.recordLinkedAdminOutcome(
      'id-1',
      [
        result({
          systems: [
            {
              system: 'entra',
              outcome: 'failed',
              added: [],
              removed: ['Finance Admins'],
              reason: 'entra: Insufficient privileges for adm-ada@acme.test (HTTP 403)',
            },
            {
              system: 'ad',
              outcome: 'not-supported',
              added: [],
              removed: ['admin-attr'],
              reason: 'The mover removes groups, nothing else.',
            },
          ],
        }),
      ],
      RUN,
      TENANT,
    );

    expect(timeline.map((e) => [e.userId, e.title, e.severity])).toEqual([
      ['id-1', 'Privileged access not removed: entra', 'error'],
      ['admin-1', 'Privileged access not removed: entra', 'error'],
      ['id-1', 'Privileged access not removed: ad', 'warning'],
    ]);
    expect(timeline[0].description).toBe(
      'TIER_1 admin account (identity admin-1): entra: Insufficient privileges for ' +
        'a•••@acme.test (HTTP 403) (not removed: Finance Admins)',
    );
    expect(audits.map((a) => [a.action, a.severity, a.resourceId])).toEqual([
      ['PRIVILEGED_ACCESS_NOT_REMOVED', 'error', 'admin-1'],
      ['PRIVILEGED_ACCESS_NOT_REMOVED', 'warning', 'admin-1'],
    ]);
    expect(audits[0].payload?.metadata?.reason).toBe(
      'entra: Insufficient privileges for a•••@acme.test (HTTP 403)',
    );
    expect(JSON.stringify([timeline, audits])).not.toContain('adm-ada@acme.test');
  });

  it('records what the profile justifies as PRIVILEGED_ACCESS_NOT_GRANTED under the person and says on the timeline that the mover grants none', async () => {
    const { activities, timeline, audits } = setup();
    const notGranted = [
      { type: 'group', action: 'add', target: 'ad', targetId: 'Db Admins' },
      { type: 'role', action: 'add', target: 'entra-id', targetId: 'role-ga' },
    ];

    await activities.recordLinkedAdminOutcome('id-1', [result({ notGranted })], RUN, TENANT);

    expect(timeline).toHaveLength(1);
    expect(timeline[0]).toMatchObject({
      userId: 'id-1',
      type: 'WORKFLOW_COMPLETED',
      severity: 'warning',
      title: 'Privileged access not granted: TIER_1 admin account',
      description:
        'The current profile justifies Db Admins (ad), role-ga (entra-id). A mover run grants ' +
        "no privileged access. [Provision] on the Users page starts the person's onboarding " +
        'run, which provisions the admin account with what the profile justifies.',
    });
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      action: 'PRIVILEGED_ACCESS_NOT_GRANTED',
      severity: 'warning',
      resourceId: 'id-1',
      payload: { metadata: { entitlementIds: ['Db Admins', 'role-ga'], adminTier: 'TIER_1' } },
    });
  });

  it('says so when the person has no admin account of the tier', async () => {
    const { activities, timeline } = setup();

    await activities.recordLinkedAdminOutcome(
      'id-1',
      [
        result({
          adminTier: 'TIER_0',
          adminIdentityId: undefined,
          notGranted: [{ type: 'role', action: 'add', target: 'entra-id', targetId: 'role-ga' }],
        }),
      ],
      RUN,
      TENANT,
    );

    expect(timeline[0].description).toBe(
      'The current profile justifies role-ga (entra-id). A mover run grants no privileged ' +
        'access. The person has no TIER_0 admin account, and the mover creates none. ' +
        "[Provision] on the Users page starts the person's onboarding run, which provisions " +
        'the admin account with what the profile justifies.',
    );
    expect(timeline[0].metadata).not.toHaveProperty('adminIdentityId');
  });

  it('notes an admin account the profile no longer justifies anything for, without an audit entry', async () => {
    const { activities, timeline, audits } = setup();

    await activities.recordLinkedAdminOutcome('id-1', [result({ unjustified: true })], RUN, TENANT);

    expect(timeline).toEqual([
      expect.objectContaining({
        userId: 'id-1',
        type: 'WORKFLOW_COMPLETED',
        severity: 'info',
        title: 'Admin account without policy access: TIER_1',
        description:
          'The current profile justifies no TIER_1 privileged access. The admin account ' +
          '(identity admin-1) was left in place: it stays disabled outside a privileged ' +
          "session and keeps what was assigned to it outside EuroID's policies. An operator " +
          'offboards it (delete on the admin identity) when it is no longer needed.',
      }),
    ]);
    expect(audits).toEqual([]);
  });

  it('records an account the target says is gone as PRIVILEGED_ACCOUNT_NOT_FOUND, a warning under the admin identity, and on both timelines', async () => {
    const { activities, timeline, audits } = setup();
    const reason = accountGoneReason('Entra ID');

    await activities.recordLinkedAdminOutcome(
      'id-1',
      [
        result({
          systems: [
            {
              system: 'entra',
              outcome: 'no-account',
              added: [],
              removed: ['Finance Admins'],
              reason,
              accountGone: true,
            },
          ],
        }),
      ],
      RUN,
      TENANT,
    );

    expect(timeline.map((e) => [e.userId, e.title, e.severity])).toEqual([
      ['id-1', 'Privileged access: no account in entra', 'warning'],
      ['admin-1', 'Privileged access: no account in entra', 'warning'],
    ]);
    expect(timeline[0].description).toBe(
      `TIER_1 admin account (identity admin-1): ${reason} (nothing left to remove: Finance Admins)`,
    );
    expect(audits.map((a) => [a.action, a.severity, a.resourceId])).toEqual([
      ['PRIVILEGED_ACCOUNT_NOT_FOUND', 'warning', 'admin-1'],
    ]);
  });

  it("records a planned no-account result as one info entry on the person's timeline and no audit entry", async () => {
    const { activities, timeline, audits } = setup();

    await activities.recordLinkedAdminOutcome(
      'id-1',
      [
        result({
          systems: [
            {
              system: 'okta',
              outcome: 'no-account',
              added: [],
              removed: ['00g-admins'],
              reason: 'The admin account is not provisioned to this system.',
            },
          ],
        }),
      ],
      RUN,
      TENANT,
    );

    expect(timeline).toEqual([
      expect.objectContaining({
        userId: 'id-1',
        severity: 'info',
        title: 'Privileged access: no account in okta',
        description:
          'TIER_1 admin account (identity admin-1): The admin account is not provisioned to ' +
          'this system. (not removed: 00g-admins)',
      }),
    ]);
    expect(audits).toEqual([]);
  });

  // The run's results come from linkedAdminSteps: a tier without an admin identity has no account
  // that could still hold access, so nothing of it is an audit warning that access may remain
  it('writes no audit entry for a tier without an admin identity, also for an entitlement no connector removes', async () => {
    const { activities, timeline, audits } = setup();
    const steps = linkedAdminSteps(
      {
        adminTier: 'TIER_0',
        provisionedSystems: [],
        toRemove: [
          { type: 'role', action: 'remove', target: 'entra-id', targetId: 'role-ga' },
          { type: 'attribute', action: 'remove', target: 'entra-id', targetId: 'admin-flag' },
        ],
        notGranted: [],
        justified: 0,
      },
      ['entra'],
    );

    await activities.recordLinkedAdminOutcome(
      'id-1',
      [
        result({
          adminTier: 'TIER_0',
          adminIdentityId: undefined,
          systems: steps.flatMap((s) => s.reported),
        }),
      ],
      RUN,
      TENANT,
    );

    expect(audits).toEqual([]);
    expect(timeline.map((e) => [e.userId, e.severity, e.title])).toEqual([
      ['id-1', 'info', 'Privileged access: no account in entra'],
    ]);
  });

  it('gives every entry an event id of its own, and the same ids on a second call', async () => {
    const { activities, timeline, audits } = setup();
    const results = [
      result({ systems: [updated('entra', ['g-1']), updated('ad', ['g-2'])] }),
      result({
        adminTier: 'TIER_0',
        adminIdentityId: undefined,
        notGranted: [{ type: 'role', action: 'add', target: 'entra-id', targetId: 'r-1' }],
      }),
    ];

    await activities.recordLinkedAdminOutcome('id-1', results, RUN, TENANT);
    const firstTimeline = timeline.map((e) => e.eventId);
    const firstAudit = audits.map((a) => a.eventId);
    await activities.recordLinkedAdminOutcome('id-1', results, RUN, TENANT);

    expect(firstTimeline).toEqual([
      'mover-linked-admin:run-1:0',
      'mover-linked-admin:run-1:1',
      'mover-linked-admin:run-1:2',
      'mover-linked-admin:run-1:3',
      'mover-linked-admin:run-1:4',
    ]);
    expect(firstAudit).toEqual([
      'mover-linked-admin:run-1:0',
      'mover-linked-admin:run-1:1',
      'mover-linked-admin:run-1:2',
    ]);
    expect(timeline.slice(5).map((e) => e.eventId)).toEqual(firstTimeline);
    expect(audits.slice(3).map((a) => a.eventId)).toEqual(firstAudit);
  });
});
