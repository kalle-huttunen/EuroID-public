/**
 * Access preview and re-evaluation against the identity's access baseline: the preview shows the
 * entitlements the policies give differently for the baseline and the current profile, writes
 * nothing and starts nothing; the re-evaluation starts the existing mover run with the baseline
 * values as previousAttributes, audited with the operator, in the request tenant.
 */
import { ConflictException, NotFoundException } from '@nestjs/common';
import { WorkflowExecutionAlreadyStartedError } from '@temporalio/common';
import { withTenantContext } from '@infrastructure/multi-tenancy/tenant-context.helper';
import type { IPolicyDecisionPort } from '@shared/interfaces/policy-decision.port';
import type { IdentityService } from '../identity/identity.service';
import type { AuditService } from '../audit/audit.service';
import type { MoverService } from './mover.service';
import { AccessReevaluationService } from './access-reevaluation.service';
import type { BaselineVerificationStore } from './baseline-verification.store';
import type { LinkedAdminChangeService } from './linked-admin-change.service';
import type { ConfigActivities } from '../../activities/config.activities';
import type { MoverLinkedAdminPlan } from '@shared/types/mover';
import { catalogModelOf } from '@testing/entitlement-catalog-model';

const TENANT = 'tenant-a';

type Profile = Record<string, unknown> & { departmentName?: string; costCenter?: string };
const op = (target: string, targetId: string) => ({
  type: 'group' as const,
  action: 'add' as const,
  target,
  targetId,
  sourcePolicy: 'p-dept',
});

/** Sales and Engineering get a group in Entra ID; Engineering also one in Okta and GitHub. */
function policyOps(profile: Profile) {
  if (profile.departmentName === 'Sales') return [op('entra-id', 'g-sales')];
  if (profile.departmentName === 'Engineering') {
    return [op('entra-id', 'g-eng'), op('okta', 'okta-eng'), op('github', 'gh-eng')];
  }
  return [];
}

function setup(
  identity: Record<string, unknown> | null,
  requests: Array<{ entitlements: Array<Record<string, unknown>> }> = [],
  catalogRows: Array<Record<string, unknown>> = [],
) {
  const identityService = {
    findIdentityById: jest.fn(async () => identity),
    buildProfileWithContractsForPolicy: jest.fn(async (doc: { profile: Profile }) => ({
      ...doc.profile,
      contracts: undefined,
    })),
  };
  const evaluatedTenants: Array<string | undefined> = [];
  const policy: IPolicyDecisionPort = {
    evaluate: jest.fn(),
    evaluateOperationsWithoutSod: jest.fn(async (user, tenantId) => {
      evaluatedTenants.push(tenantId);
      return policyOps(user as unknown as Profile);
    }),
  } as unknown as IPolicyDecisionPort;
  const moverService = { triggerMover: jest.fn(async () => `t-${TENANT}-mover-id-1`) };
  const auditService = { log: jest.fn(async () => ({})), logFireAndForget: jest.fn() };
  const accessRequests = {
    find: jest.fn(() => ({ lean: () => ({ exec: async () => requests }) })),
  };
  const baselineChecks = {
    summaryOf: jest.fn(
      async (): Promise<{ status: string; findings: number; checkedAt: Date } | null> => null,
    ),
  };
  const linkedAdmins = {
    plan: jest.fn(async (..._args: unknown[]): Promise<MoverLinkedAdminPlan> => ({ tiers: [] })),
  };
  const config = {
    getActiveTargetSystems: jest.fn(async (..._args: unknown[]) => ['entra', 'ad', 'okta']),
  };
  const service = new AccessReevaluationService(
    identityService as unknown as IdentityService,
    moverService as unknown as MoverService,
    auditService as unknown as AuditService,
    policy,
    accessRequests as unknown as ConstructorParameters<typeof AccessReevaluationService>[4],
    catalogModelOf(() => catalogRows) as unknown as ConstructorParameters<
      typeof AccessReevaluationService
    >[5],
    baselineChecks as unknown as BaselineVerificationStore,
    linkedAdmins as unknown as LinkedAdminChangeService,
    config as unknown as ConfigActivities,
  );
  return {
    service,
    identityService,
    policy,
    moverService,
    auditService,
    evaluatedTenants,
    baselineChecks,
    linkedAdmins,
    config,
  };
}

const inTenant = <T>(fn: () => Promise<T>) => withTenantContext(TENANT, fn);

const identity = (over: Record<string, unknown> = {}) => ({
  _id: 'id-1',
  profile: { email: 'ada@acme.test', firstName: 'Ada', departmentName: 'Engineering' },
  provisioning: [
    { targetSystem: 'entra-id', status: 'SYNCED' },
    { targetSystem: 'okta', status: 'SYNCED' },
  ],
  accessBaseline: {
    attributes: { departmentName: 'Sales' },
    recordedAt: new Date('2026-11-01T08:00:00Z'),
    recordedBy: 'provisioning',
  },
  ...over,
});

describe('AccessReevaluationService', () => {
  describe('preview', () => {
    // The mover keeps what an active access request also grants (hunt 03 F9), so the preview
    // shows no such removal either
    it('leaves out a removal of what an active access request also grants', async () => {
      const { service } = setup(identity(), [
        { entitlements: [{ system: 'entra-id', entitlementType: 'Group', nativeId: 'g-sales' }] },
      ]);

      const preview = await inTenant(() => service.preview('id-1'));

      expect(preview.toRemove).toEqual([]);
      expect(preview.toAdd.map((e) => e.targetId)).toEqual(['g-eng', 'okta-eng', 'gh-eng']);
    });

    // As the mover run: a policy naming the group by display name, a request holding its id
    it('leaves out a removal a policy names by display name that an active request grants', async () => {
      const finance = '0b5c1f8e-3d2a-4c6b-9e7f-1a2b3c4d5e6f';
      const { service, policy } = setup(
        identity(),
        [{ entitlements: [{ system: 'entra-id', entitlementType: 'Group', nativeId: finance }] }],
        [
          {
            tenantId: TENANT,
            system: 'entra-id',
            type: 'Group',
            nativeId: finance,
            name: 'Finance Team',
          },
        ],
      );
      (policy.evaluateOperationsWithoutSod as jest.Mock).mockImplementation(async (user) =>
        (user as Profile).departmentName === 'Sales'
          ? [op('entra-id', 'Finance Team'), op('okta', 'okta-sales')]
          : [op('entra-id', 'g-eng')],
      );

      const preview = await inTenant(() => service.preview('id-1'));

      expect(preview.toRemove.map((e) => e.targetId)).toEqual(['okta-sales']);
    });

    // As the mover run: the policy's name in another case than the catalog's
    it('leaves out a removal a policy names by display name in another case that a request grants', async () => {
      const finance = '0b5c1f8e-3d2a-4c6b-9e7f-1a2b3c4d5e6f';
      const { service, policy } = setup(
        identity(),
        [{ entitlements: [{ system: 'entra-id', entitlementType: 'Group', nativeId: finance }] }],
        [
          {
            tenantId: TENANT,
            system: 'entra-id',
            type: 'Group',
            nativeId: finance,
            name: 'Finance Team',
          },
        ],
      );
      (policy.evaluateOperationsWithoutSod as jest.Mock).mockImplementation(async (user) =>
        (user as Profile).departmentName === 'Sales'
          ? [op('entra-id', 'finance team'), op('okta', 'okta-sales')]
          : [op('entra-id', 'g-eng')],
      );

      const preview = await inTenant(() => service.preview('id-1'));

      expect(preview.toRemove.map((e) => e.targetId)).toEqual(['okta-sales']);
    });

    it('shows what changed since the baseline and the entitlements to add and remove', async () => {
      const { service, moverService, auditService, evaluatedTenants } = setup(identity());

      const preview = await inTenant(() => service.preview('id-1'));

      expect(preview).toEqual({
        identityId: 'id-1',
        baselineRecordedAt: '2026-11-01T08:00:00.000Z',
        baselineBackfilledAt: null,
        changes: [{ field: 'departmentName', before: 'Sales', after: 'Engineering' }],
        toAdd: [
          {
            type: 'group',
            target: 'entra-id',
            targetId: 'g-eng',
            sourcePolicy: 'p-dept',
            appliedByMover: true,
          },
          {
            type: 'group',
            target: 'okta',
            targetId: 'okta-eng',
            sourcePolicy: 'p-dept',
            appliedByMover: true,
          },
          {
            type: 'group',
            target: 'github',
            targetId: 'gh-eng',
            sourcePolicy: 'p-dept',
            appliedByMover: false,
          },
        ],
        toRemove: [
          {
            type: 'group',
            target: 'entra-id',
            targetId: 'g-sales',
            sourcePolicy: 'p-dept',
            appliedByMover: true,
          },
        ],
        provisionedTargets: ['entra-id', 'okta'],
        canReevaluate: true,
        privileged: [],
      });
      expect(evaluatedTenants).toEqual([TENANT, TENANT]);
      // Read-only: no workflow, no audit entry.
      expect(moverService.triggerMover).not.toHaveBeenCalled();
      expect(auditService.log).not.toHaveBeenCalled();
      expect(auditService.logFireAndForget).not.toHaveBeenCalled();
    });

    it('shows what a re-evaluation would remove from each linked admin account and what it would not grant', async () => {
      const { service, linkedAdmins } = setup(identity());
      const role = { type: 'role', action: 'add', target: 'entra-id', targetId: 'role-ga' };
      const adGroup = { type: 'group', action: 'add', target: 'ad', targetId: 'ad-admins' };
      linkedAdmins.plan.mockResolvedValue({
        tiers: [
          {
            adminTier: 'TIER_0',
            adminIdentityId: 'adm-0',
            provisionedSystems: ['entra-id'],
            toRemove: [{ ...role, sourcePolicy: 'p-sales-admin' }],
            notGranted: [],
            justified: 0,
          },
          {
            adminTier: 'TIER_1',
            provisionedSystems: [],
            toRemove: [],
            notGranted: [adGroup],
            justified: 1,
          },
        ],
      });

      const preview = await inTenant(() => service.preview('id-1'));

      expect(preview.privileged).toEqual([
        {
          adminTier: 'TIER_0',
          adminIdentityId: 'adm-0',
          toRemove: [
            {
              type: 'role',
              target: 'entra-id',
              targetId: 'role-ga',
              sourcePolicy: 'p-sales-admin',
              appliedByMover: true,
            },
          ],
          notRemoved: [],
          notGranted: [],
          unjustified: true,
        },
        {
          adminTier: 'TIER_1',
          toRemove: [],
          notRemoved: [],
          notGranted: [
            { type: 'group', target: 'ad', targetId: 'ad-admins', appliedByMover: true },
          ],
          unjustified: false,
        },
      ]);
      // The run's planner, with the profile and the baseline's values as the "before" side
      expect(linkedAdmins.plan).toHaveBeenCalledTimes(1);
      const [input] = linkedAdmins.plan.mock.calls[0] as [Record<string, unknown>];
      expect(input).toMatchObject({
        now: { departmentName: 'Engineering' },
        before: { departmentName: 'Sales' },
        baselineAt: new Date('2026-11-01T08:00:00Z'),
        tenantId: TENANT,
      });
      expect((input.identity as { _id: string })._id).toBe('id-1');
    });

    // The modal is the dry run of the run: a removal the run reports as planned no-account or
    // not-supported reaches no connector, so the preview shows it as not removed, with the reason
    it("shows as removals only what would reach a connector, and the rest as not removed with the run's reason", async () => {
      const { service, linkedAdmins, config } = setup(identity());
      const remove = (type: string, target: string, targetId: string) => ({
        type,
        action: 'remove',
        target,
        targetId,
        sourcePolicy: 'p-sales-admin',
      });
      linkedAdmins.plan.mockResolvedValue({
        tiers: [
          {
            adminTier: 'TIER_0',
            adminIdentityId: 'adm-0',
            provisionedSystems: ['entra-id', 'servicenow'],
            toRemove: [
              remove('role', 'entra-id', 'role-ga'),
              remove('attribute', 'entra-id', 'admin-flag'),
              remove('group', 'okta', 'okta-admins'),
              remove('role', 'servicenow', 'itil-admin'),
            ],
            notGranted: [],
            justified: 0,
          },
          {
            adminTier: 'TIER_1',
            provisionedSystems: [],
            toRemove: [remove('group', 'ad', 'ad-admins')],
            notGranted: [],
            justified: 0,
          },
        ],
      });

      const preview = await inTenant(() => service.preview('id-1'));

      const entitlement = (type: string, target: string, targetId: string, applied = true) => ({
        type,
        target,
        targetId,
        sourcePolicy: 'p-sales-admin',
        appliedByMover: applied,
      });
      expect(config.getActiveTargetSystems).toHaveBeenCalledWith(TENANT);
      expect(preview.privileged).toEqual([
        {
          adminTier: 'TIER_0',
          adminIdentityId: 'adm-0',
          toRemove: [entitlement('role', 'entra-id', 'role-ga')],
          notRemoved: [
            {
              system: 'entra',
              outcome: 'not-supported',
              reason:
                'The mover removes groups, directory roles and licenses in Entra ID and groups ' +
                'in Active Directory, Okta and SCIM, nothing else.',
              entitlements: [entitlement('attribute', 'entra-id', 'admin-flag', false)],
            },
            {
              system: 'okta',
              outcome: 'no-account',
              reason: 'The admin account is not provisioned to this system.',
              entitlements: [entitlement('group', 'okta', 'okta-admins')],
            },
            {
              system: 'servicenow',
              outcome: 'not-supported',
              reason:
                'This system is not an active target on the canvas, so EuroID cannot change ' +
                'the account there.',
              entitlements: [entitlement('role', 'servicenow', 'itil-admin', false)],
            },
          ],
          notGranted: [],
          unjustified: true,
        },
        {
          adminTier: 'TIER_1',
          toRemove: [],
          notRemoved: [
            {
              system: 'ad',
              outcome: 'no-account',
              reason: 'The person has no live TIER_1 admin account.',
              entitlements: [entitlement('group', 'ad', 'ad-admins')],
            },
          ],
          notGranted: [],
          unjustified: false,
        },
      ]);
    });

    it('answers an empty privileged list without a baseline', async () => {
      const { service, linkedAdmins } = setup(identity({ accessBaseline: undefined }));

      const preview = await inTenant(() => service.preview('id-1'));

      expect(preview.privileged).toEqual([]);
      expect(linkedAdmins.plan).not.toHaveBeenCalled();
    });

    it('leaves names and contact data out of the changes', async () => {
      const { service } = setup(
        identity({
          profile: { email: 'new@acme.test', firstName: 'Adaline', departmentName: 'Sales' },
        }),
      );

      const preview = await inTenant(() => service.preview('id-1'));

      expect(preview.changes).toEqual([]);
      expect(preview.toAdd).toEqual([]);
      expect(preview.toRemove).toEqual([]);
      expect(JSON.stringify(preview)).not.toContain('acme.test');
    });

    // R1: a lifted access review exclusion gives its access back at the next run. The baseline
    // side still leaves out what exclusions lifted after the baseline took away.
    it('shows the access of a lifted exclusion as an add, no attribute changed', async () => {
      const { service, policy } = setup(
        identity({
          profile: { email: 'ada@acme.test', firstName: 'Ada', departmentName: 'Sales' },
        }),
      );
      jest
        .mocked(policy.evaluateOperationsWithoutSod)
        .mockImplementation(async (_user, _tenantId, options) =>
          options?.reviewExclusionsLiftedSince ? [] : [op('entra-id', 'g-sales')],
        );

      const preview = await inTenant(() => service.preview('id-1'));

      expect(preview.changes).toEqual([]);
      expect(preview.toAdd.map((e) => e.targetId)).toEqual(['g-sales']);
      expect(preview.toRemove).toEqual([]);
      expect(policy.evaluateOperationsWithoutSod).toHaveBeenCalledWith(
        expect.objectContaining({ departmentName: 'Sales' }),
        TENANT,
        { reviewExclusionsLiftedSince: new Date('2026-11-01T08:00:00Z') },
      );
    });

    it('says when the baseline was backfilled and how far its check is', async () => {
      const backfilledAt = new Date('2026-11-29T00:00:00Z');
      const checkedAt = new Date('2026-12-01T09:00:00Z');
      const { service, baselineChecks } = setup(
        identity({
          accessBaseline: {
            attributes: { departmentName: 'Sales' },
            recordedAt: backfilledAt,
            recordedBy: 'migration',
            backfilledAt,
          },
        }),
      );
      baselineChecks.summaryOf.mockResolvedValue({
        status: 'pending-review',
        findings: 2,
        checkedAt,
      });

      const preview = await inTenant(() => service.preview('id-1'));

      expect(preview.baselineBackfilledAt).toBe('2026-11-29T00:00:00.000Z');
      expect(preview.baselineVerification).toEqual({
        status: 'pending-review',
        findings: 2,
        checkedAt: '2026-12-01T09:00:00.000Z',
      });
      expect(baselineChecks.summaryOf).toHaveBeenCalledWith(TENANT, 'id-1');
    });

    it('answers baselineBackfilledAt: null for a baseline a provisioning or a mover run recorded', async () => {
      const { service } = setup(identity());

      const preview = await inTenant(() => service.preview('id-1'));

      expect(preview.baselineBackfilledAt).toBeNull();
      expect(preview).not.toHaveProperty('baselineVerification');
    });

    it('says why it cannot tell what to remove without a baseline', async () => {
      const { service, policy } = setup(identity({ accessBaseline: undefined }));

      const preview = await inTenant(() => service.preview('id-1'));

      expect(preview).toMatchObject({
        baselineRecordedAt: null,
        changes: [],
        toAdd: [],
        toRemove: [],
        canReevaluate: false,
        blockedReason: expect.stringContaining('cannot tell what to remove'),
      });
      expect(policy.evaluateOperationsWithoutSod).not.toHaveBeenCalled();
    });

    it('cannot re-evaluate an identity with no provisioned target', async () => {
      const { service } = setup(
        identity({ provisioning: [{ targetSystem: 'entra-id', status: 'ERROR' }] }),
      );

      const preview = await inTenant(() => service.preview('id-1'));

      expect(preview.canReevaluate).toBe(false);
      expect(preview.blockedReason).toMatch(/onboarding gives it access/);
    });

    it('counts a target whose last mover run failed there as provisioned (hasProvisionedAccount)', async () => {
      // SYNCED once (provisionedAt), then the mover's own run there ended in ERROR
      const { service } = setup(
        identity({
          provisioning: [
            { targetSystem: 'entra-id', status: 'ERROR', provisionedAt: new Date('2026-11-02') },
            { targetSystem: 'okta', status: 'ERROR' },
          ],
        }),
      );

      const preview = await inTenant(() => service.preview('id-1'));

      expect(preview.provisionedTargets).toEqual(['entra-id']);
      expect(preview.canReevaluate).toBe(true);
    });

    it('404 for an identity not found in the tenant', async () => {
      const { service } = setup(null);
      await expect(inTenant(() => service.preview('id-x'))).rejects.toBeInstanceOf(
        NotFoundException,
      );
    });
  });

  describe('reevaluate', () => {
    it('starts the mover with the baseline values and audits the operator', async () => {
      const { service, moverService, auditService } = setup(identity());

      const result = await inTenant(() => service.reevaluate('id-1', 'ops@acme.test'));

      expect(result).toEqual({
        workflowId: `t-${TENANT}-mover-id-1`,
        changedFields: ['departmentName'],
      });
      expect(moverService.triggerMover).toHaveBeenCalledWith(
        {
          identityId: 'id-1',
          tenantId: TENANT,
          changedFields: ['departmentName'],
          previousAttributes: { departmentName: 'Sales' },
          trigger: 're-evaluate',
        },
        { requestedBy: 'ops@acme.test' },
      );
      expect(auditService.log).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'ACCESS_REEVALUATION_REQUESTED',
          actor: 'ops@acme.test',
          resourceType: 'identity',
          resourceId: 'id-1',
          tenantId: TENANT,
          payload: {
            metadata: { workflowId: `t-${TENANT}-mover-id-1`, changedFields: ['departmentName'] },
          },
        }),
      );
      expect(JSON.stringify(auditService.log.mock.calls)).not.toContain('ada@acme.test');
    });

    it('starts an identity without an email too: the mover reads it by id', async () => {
      const { service, moverService } = setup(
        identity({ profile: { firstName: 'Ada', departmentName: 'Engineering' } }),
      );

      await inTenant(() => service.reevaluate('id-1', 'ops@acme.test'));

      expect(moverService.triggerMover).toHaveBeenCalledWith(
        expect.objectContaining({
          identityId: 'id-1',
          previousAttributes: { departmentName: 'Sales' },
        }),
        { requestedBy: 'ops@acme.test' },
      );
    });

    it('starts an identity whose only target is in ERROR after a failed mover run', async () => {
      const { service, moverService } = setup(
        identity({
          provisioning: [
            { targetSystem: 'okta', status: 'ERROR', provisionedAt: new Date('2026-11-02') },
          ],
        }),
      );

      await inTenant(() => service.reevaluate('id-1', 'ops@acme.test'));

      expect(moverService.triggerMover).toHaveBeenCalledWith(
        expect.objectContaining({ identityId: 'id-1', trigger: 're-evaluate' }),
        { requestedBy: 'ops@acme.test' },
      );
    });

    it('409 without a baseline or without a provisioned target, nothing started', async () => {
      for (const over of [
        { accessBaseline: undefined },
        { provisioning: [{ targetSystem: 'entra-id', status: 'DEPROVISIONED' }] },
        // Onboarding failed there before any account existed
        { provisioning: [{ targetSystem: 'okta', status: 'ERROR' }] },
        // Deprovisioned, then a provision that failed: the removed account is no account
        {
          provisioning: [
            { targetSystem: 'okta', status: 'ERROR', provisionedAt: null, writebackComplete: true },
          ],
        },
      ]) {
        const { service, moverService } = setup(identity(over));
        await expect(
          inTenant(() => service.reevaluate('id-1', 'ops@acme.test')),
        ).rejects.toBeInstanceOf(ConflictException);
        expect(moverService.triggerMover).not.toHaveBeenCalled();
      }
    });

    it('409 while a mover run for the identity is in progress, not audited', async () => {
      const { service, moverService, auditService } = setup(identity());
      moverService.triggerMover.mockRejectedValueOnce(
        new WorkflowExecutionAlreadyStartedError('already started', 'wf', 'moverWorkflow'),
      );

      await expect(inTenant(() => service.reevaluate('id-1', 'ops@acme.test'))).rejects.toThrow(
        'already in progress',
      );
      expect(auditService.log).not.toHaveBeenCalled();
    });

    it('404 for an identity not found in the tenant', async () => {
      const { service, moverService } = setup(null);
      await expect(
        inTenant(() => service.reevaluate('id-x', 'ops@acme.test')),
      ).rejects.toBeInstanceOf(NotFoundException);
      expect(moverService.triggerMover).not.toHaveBeenCalled();
    });
  });
});
