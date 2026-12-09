/**
 * What the check of a backfilled access baseline asks each target, against mocked identity,
 * policy engine, canvas and access request reads: the managed entitlements the current profile
 * does not justify, per provisioned system the mover changes, without what an active access
 * request grants; who is skipped and why; nothing written.
 */
import type { Model } from 'mongoose';
import type { ConfigActivities } from '../../activities/config.activities';
import type { AccessRequestDocument } from '../access-requests/schemas/access-request.schema';
import type { EntitlementCatalogDocument } from '../entitlement-catalog/schemas/entitlement-catalog.schema';
import type { IdentityService } from '../identity/identity.service';
import type { IdentityDocument } from '../identity/schemas/identity.schema';
import type { PolicyEngineService } from '../policy/policy-engine.service';
import { BaselineCheckService } from './baseline-check.service';

const TENANT = 'tenant-a';
const ID = '64b000000000000000000001';

const op = (target: string, targetId: string, sourcePolicy: string, type = 'group') => ({
  type: type as 'group',
  action: 'add' as const,
  target,
  targetId,
  sourcePolicy,
});

function identity(over: Record<string, unknown> = {}): IdentityDocument {
  return {
    _id: ID,
    tenantId: TENANT,
    profile: { email: 'ada@acme.test', status: 'ACTIVE', employmentType: 'FULL_TIME' },
    accessBaseline: {
      attributes: { departmentName: 'Engineering' },
      recordedAt: new Date('2026-11-29T00:00:00Z'),
      recordedBy: 'provisioning',
      backfilledAt: new Date('2026-11-29T00:00:00Z'),
    },
    sources: [{ sourceName: 'entra-id', externalId: 'obj-1', sourceRole: 'target' }],
    provisioning: [
      { targetSystem: 'entra-id', status: 'SYNCED' },
      { targetSystem: 'okta', status: 'SYNCED' },
    ],
    ...over,
  } as unknown as IdentityDocument;
}

const leanFind = (rows: unknown[]) => ({
  find: jest.fn(() => ({ lean: () => ({ exec: async () => rows }) })),
});

function setup(
  opts: {
    identity?: IdentityDocument | null;
    grantable?: ReturnType<typeof op>[];
    justified?: ReturnType<typeof op>[];
    systems?: string[];
    requests?: unknown[];
  } = {},
) {
  const identityService = {
    findIdentityById: jest.fn(async () =>
      opts.identity === undefined ? identity() : opts.identity,
    ),
    buildProfileWithContractsForPolicy: jest.fn(async () => ({
      email: 'ada@acme.test',
      departmentName: 'Engineering',
    })),
  };
  const policyEngine = {
    managedAccessFor: jest.fn(async () => ({
      grantable: opts.grantable ?? [
        op('entra-id', 'Sales Team', 'Sales'),
        op('entra-id', 'Eng Team', 'Eng'),
        op('okta', '00g-sales', 'Sales'),
        op('entra-id', 'E5', 'Sales', 'license'),
        op('github', 'team-sales', 'Sales'),
      ],
      justified: opts.justified ?? [op('entra-id', 'Eng Team', 'Eng')],
    })),
  };
  const configActivities = {
    getActiveTargetSystems: jest.fn(async () => opts.systems ?? ['entra', 'okta', 'github']),
  };
  const requests = leanFind(opts.requests ?? []);
  const catalog = leanFind([]);
  const service = new BaselineCheckService(
    identityService as unknown as IdentityService,
    policyEngine as unknown as PolicyEngineService,
    configActivities as unknown as ConfigActivities,
    requests as unknown as Model<AccessRequestDocument>,
    catalog as unknown as Model<EntitlementCatalogDocument>,
  );
  return { service, identityService, policyEngine, configActivities, requests };
}

describe('BaselineCheckService.plan', () => {
  it('plans the managed entitlements the profile does not justify, per provisioned system', async () => {
    const { service, policyEngine } = setup();

    const plan = await service.plan(ID, TENANT);

    expect(policyEngine.managedAccessFor).toHaveBeenCalledWith(
      { email: 'ada@acme.test', departmentName: 'Engineering' },
      TENANT,
    );
    expect(plan).toEqual({
      outcome: 'check',
      systems: [
        {
          system: 'entra',
          connector: 'entra',
          candidates: [
            { type: 'group', targetId: 'Sales Team', sourcePolicy: 'Sales' },
            { type: 'license', targetId: 'E5', sourcePolicy: 'Sales' },
          ],
          justified: [{ type: 'group', targetId: 'Eng Team', sourcePolicy: 'Eng' }],
        },
        {
          system: 'okta',
          connector: 'okta',
          candidates: [{ type: 'group', targetId: '00g-sales', sourcePolicy: 'Sales' }],
          justified: [],
        },
      ],
      unchecked: [],
      requestGrants: [],
    });
  });

  it('matches the canvas system entra with a provisioning entry named entra-id', async () => {
    const { service } = setup({ systems: ['entra'] });

    const plan = await service.plan(ID, TENANT);

    expect(plan.outcome === 'check' && plan.systems.map((s) => s.system)).toEqual(['entra']);
  });

  it('leaves out what an active access request grants', async () => {
    const { service } = setup({
      requests: [
        {
          requestId: 'r-1',
          status: 'ACTIVE',
          entitlements: [{ system: 'okta', entitlementType: 'Group', nativeId: '00g-sales' }],
        },
      ],
    });

    const plan = await service.plan(ID, TENANT);

    expect(plan.outcome).toBe('check');
    if (plan.outcome !== 'check') return;
    expect(plan.systems.map((s) => s.system)).toEqual(['entra']);
    expect(plan.requestGrants).toEqual([{ system: 'okta', type: 'group', nativeId: '00g-sales' }]);
  });

  it('skips a service account, an admin account, an inactive identity and a tenant without an active policy, each with its reason', async () => {
    const cases: Array<[ReturnType<typeof setup>, RegExp]> = [
      [
        setup({
          identity: identity({ profile: { status: 'ACTIVE', employmentType: 'SERVICE_ACCOUNT' } }),
        }),
        /service or admin account/,
      ],
      [
        setup({
          identity: identity({ profile: { status: 'ACTIVE', employmentType: 'ADMIN_ACCOUNT' } }),
        }),
        /service or admin account/,
      ],
      [setup({ identity: identity({ profile: { status: 'TERMINATED' } }) }), /terminated/],
      [setup({ grantable: [], justified: [] }), /no active policy/],
    ];

    for (const [{ service, configActivities }, reason] of cases) {
      const plan = await service.plan(ID, TENANT);
      expect(plan).toEqual({ outcome: 'skip', reason: expect.stringMatching(reason) });
      expect(configActivities.getActiveTargetSystems).not.toHaveBeenCalled();
    }
  });

  it('answers gone for an identity without a backfilled baseline', async () => {
    const recorded = identity();
    delete (recorded.accessBaseline as { backfilledAt?: Date }).backfilledAt;

    await expect(setup({ identity: recorded }).service.plan(ID, TENANT)).resolves.toEqual({
      outcome: 'gone',
    });
    await expect(setup({ identity: null }).service.plan(ID, TENANT)).resolves.toEqual({
      outcome: 'gone',
    });
  });

  it('reports a provisioned system that is no active target as unchecked', async () => {
    const { service } = setup({ systems: ['entra'] });

    const plan = await service.plan(ID, TENANT);

    expect(plan.outcome === 'check' && plan.unchecked).toEqual([
      { system: 'okta', reason: expect.stringContaining('not an active target on the canvas') },
    ]);
  });

  it('plans no system for a profile whose policies grant everything grantable', async () => {
    const all = [op('entra-id', 'Sales Team', 'Sales'), op('okta', '00g-sales', 'Sales')];
    const { service } = setup({ grantable: all, justified: all });

    await expect(service.plan(ID, TENANT)).resolves.toEqual({
      outcome: 'check',
      systems: [],
      unchecked: [],
      requestGrants: [],
    });
  });

  it('plans no candidate that the engine did not answer as grantable', async () => {
    // The identity is known to hold "Hand Made" in Entra ID; no active policy grants it
    const { service } = setup({
      grantable: [op('entra-id', 'Sales Team', 'Sales'), op('entra-id', 'Finance', 'Finance')],
      justified: [],
    });

    const plan = await service.plan(ID, TENANT);

    expect(plan.outcome).toBe('check');
    if (plan.outcome !== 'check') return;
    const ids = plan.systems.flatMap((s) => s.candidates.map((c) => c.targetId));
    expect(ids).toEqual(['Sales Team', 'Finance']);
    expect(ids).not.toContain('Hand Made');
  });
});
