/**
 * A person may start an onboarding run only if their roles would let them create, by hand, an
 * admin account of every tier the run would create or grant to (admin-tier-roles.ts). The check
 * evaluates the person as the workflow does: the identity read by the email the run reads it by,
 * its profile with contracts for the policies, the policy engine's evaluation with the PAM split,
 * and the admin operations grouped by tier as onboarding groups them (an operation without a tier
 * counts as TIER_1). A refusal is a 403 naming the tier and the role and a warning audit entry
 * under the requester with the person's identity id and the tier, no address of the person.
 */
import { ForbiddenException } from '@nestjs/common';
import { OnboardingTierCheckService } from './onboarding-tier-check.service';
import type { IdentityService } from '../identity/identity.service';
import type { IPolicyDecisionPort } from '@shared/interfaces/policy-decision.port';
import type { AuditService } from '../audit/audit.service';

const ID = '64b7f0c2a1b2c3d4e5f60718';
const EMAIL = 'ada@corp.example';
const TENANT = 'tenant-a';
const OPERATOR = { actor: 'ops@corp.example', roles: ['operator'] };

describe('OnboardingTierCheckService', () => {
  const identity = { _id: ID, tenantId: TENANT, profile: { email: EMAIL, departmentName: 'IT' } };
  const findIdentityByEmail = jest.fn();
  const buildProfileWithContractsForPolicy = jest.fn();
  const evaluateIntentWithoutSod = jest.fn();
  const log = jest.fn();
  const check = new OnboardingTierCheckService(
    { findIdentityByEmail, buildProfileWithContractsForPolicy } as unknown as IdentityService,
    { evaluateIntentWithoutSod } as unknown as IPolicyDecisionPort,
    { log } as unknown as AuditService,
  );
  const adminOps = (...tiers: Array<string | undefined>) =>
    tiers.map((adminTier, i) => ({
      action: 'add',
      target: 'entra-id',
      targetId: `role-${i}`,
      ...(adminTier ? { adminTier } : {}),
    }));

  beforeEach(() => {
    findIdentityByEmail.mockReset().mockResolvedValue(identity);
    buildProfileWithContractsForPolicy
      .mockReset()
      .mockResolvedValue({ email: EMAIL, departmentName: 'IT' });
    evaluateIntentWithoutSod.mockReset();
    log.mockReset().mockResolvedValue({});
  });

  const run = (roles: string[]) =>
    check.assertMayOnboard({ identityId: ID, email: EMAIL }, { ...OPERATOR, roles }, TENANT);

  it('evaluates the person as the workflow does: by the email, with contracts and the id', async () => {
    evaluateIntentWithoutSod.mockResolvedValue({ operations: [], adminOperations: [] });

    await run(['operator']);

    expect(findIdentityByEmail).toHaveBeenCalledWith(EMAIL);
    expect(buildProfileWithContractsForPolicy).toHaveBeenCalledWith(identity);
    expect(evaluateIntentWithoutSod).toHaveBeenCalledWith(
      { email: EMAIL, departmentName: 'IT', _id: ID },
      TENANT,
    );
  });

  it('lets a run without admin operations start, and writes nothing', async () => {
    evaluateIntentWithoutSod.mockResolvedValue({ operations: [{}], adminOperations: [] });

    await expect(run(['operator'])).resolves.toBeUndefined();
    expect(log).not.toHaveBeenCalled();
  });

  it('lets a run start when the roles may create every tier it holds', async () => {
    evaluateIntentWithoutSod.mockResolvedValue({
      operations: [],
      adminOperations: adminOps('TIER_1', 'TIER_2'),
    });

    await expect(run(['policy-admin'])).resolves.toBeUndefined();
    await expect(run(['super-admin'])).resolves.toBeUndefined();
    expect(log).not.toHaveBeenCalled();
  });

  it('refuses a Tier 0 run to an operator: 403 naming the tier and the role, audited', async () => {
    evaluateIntentWithoutSod.mockResolvedValue({
      operations: [],
      adminOperations: adminOps('TIER_2', 'TIER_0'),
    });

    const refused = run(['operator', 'connector-admin']);

    await expect(refused).rejects.toBeInstanceOf(ForbiddenException);
    await expect(refused).rejects.toThrow(
      /TIER_0 admin account.*requires the super-admin role.*Ask a user with that role/,
    );
    expect(log).toHaveBeenCalledTimes(1);
    const [entry] = log.mock.calls[0] as [Record<string, unknown>];
    expect(entry).toMatchObject({
      action: 'ONBOARDING_REFUSED',
      severity: 'warning',
      actor: 'ops@corp.example',
      resourceType: 'identity',
      resourceId: ID,
      tenantId: TENANT,
      payload: {
        metadata: {
          identityId: ID,
          adminTier: 'TIER_0',
          refusedTiers: ['TIER_0'],
          requiredRoles: ['super-admin'],
        },
      },
    });
    expect(JSON.stringify(entry)).not.toContain(EMAIL);
  });

  it('counts an admin operation without a tier as TIER_1, as onboarding does', async () => {
    evaluateIntentWithoutSod.mockResolvedValue({
      operations: [],
      adminOperations: adminOps(undefined),
    });

    await expect(run(['connector-admin'])).rejects.toThrow(/TIER_1 admin account/);
    await expect(run(['policy-admin'])).resolves.toBeUndefined();
  });

  it('names the highest tier first when several are refused', async () => {
    evaluateIntentWithoutSod.mockResolvedValue({
      operations: [],
      adminOperations: adminOps('TIER_2', 'TIER_1', 'TIER_0'),
    });

    await expect(run(['operator'])).rejects.toThrow(/^Onboarding .* TIER_0 /);
    const [entry] = log.mock.calls[0] as [{ payload: { metadata: { refusedTiers: string[] } } }];
    expect(entry.payload.metadata.refusedTiers).toEqual(['TIER_0', 'TIER_1', 'TIER_2']);
  });

  it('checks nothing for an email no identity has (the run fails on its own)', async () => {
    findIdentityByEmail.mockResolvedValue(null);

    await expect(run(['operator'])).resolves.toBeUndefined();
    expect(evaluateIntentWithoutSod).not.toHaveBeenCalled();
  });
});
