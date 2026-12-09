/**
 * POST /onboarding/start ([Provision] on the Users page) names the person by email. The run's
 * workflow id is built from the identity's id (plan 2.0dn), so the controller reads the identity
 * first; an email no identity of the tenant has is a 404 the caller can act on, where before a
 * run started and failed in Temporal (UserNotFound).
 */
import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { OnboardingController } from './onboarding.controller';
import type { OnboardingService } from './onboarding.service';
import type { IdentityService } from '../identity/identity.service';
import type { AdminTierChangeCheckService } from '../identity/admin-tier-change-check.service';
import type { AuthUser } from '@infrastructure/auth/auth-user.decorator';
import { withTenantContext } from '@infrastructure/multi-tenancy/tenant-context.helper';

const ID = '64b7f0c2a1b2c3d4e5f60718';
const EMAIL = 'ada@corp.example';
const OPERATOR = {
  sub: 'u-ops',
  email: 'ops@corp.example',
  name: 'Ops',
  roles: ['operator'],
  tenantId: 'tenant-a',
} as AuthUser;

describe('OnboardingController.startWorkflow', () => {
  const triggerOnboarding = jest.fn();
  const findIdentityByEmail = jest.fn();
  const assertMayChange = jest.fn();
  const controller = new OnboardingController(
    { triggerOnboarding } as unknown as OnboardingService,
    { findIdentityByEmail } as unknown as IdentityService,
    { assertMayChange } as unknown as AdminTierChangeCheckService,
  );

  beforeEach(() => {
    triggerOnboarding.mockReset().mockResolvedValue(`t-tenant-a-onboard-${ID}`);
    findIdentityByEmail.mockReset();
    assertMayChange.mockReset().mockResolvedValue(undefined);
  });

  // Review finding 3, 2026-12-01: onboarding provisions the person it names. Named by an admin
  // identity's email, the run would provision that admin account: a change of it, so the identity
  // itself goes through the tier check (the tiers its policies grant are checked by the run).
  it('refuses an admin identity whose tier the caller may not create, starting nothing', async () => {
    findIdentityByEmail.mockResolvedValue({ _id: ID, profile: { email: EMAIL } });
    const refusal = new ForbiddenException('Not changed: this identity is a TIER_0 admin account');
    assertMayChange.mockRejectedValue(refusal);

    await expect(controller.startWorkflow({ email: EMAIL }, OPERATOR)).rejects.toBe(refusal);

    expect(assertMayChange).toHaveBeenCalledWith(ID, OPERATOR, 'POST /onboarding/start');
    expect(triggerOnboarding).not.toHaveBeenCalled();
  });

  it("starts the run for the identity with this email and answers the run's id", async () => {
    findIdentityByEmail.mockResolvedValue({ _id: ID, profile: { email: EMAIL } });

    const res = await controller.startWorkflow({ email: EMAIL }, OPERATOR);

    expect(findIdentityByEmail).toHaveBeenCalledWith(EMAIL);
    expect(triggerOnboarding).toHaveBeenCalledWith(
      { identityId: ID, email: EMAIL },
      { person: { actor: 'ops@corp.example', roles: ['operator'] }, checkAtStart: true },
      { requestedBy: 'ops@corp.example' },
    );
    expect(res).toEqual(
      expect.objectContaining({
        workflowId: `t-tenant-a-onboard-${ID}`,
        trackingUrl: expect.stringContaining(`t-tenant-a-onboard-${ID}`),
      }),
    );
  });

  it('answers 404 with what to do for an email no identity has, and starts nothing', async () => {
    findIdentityByEmail.mockResolvedValue(null);

    const started = controller.startWorkflow({ email: EMAIL }, OPERATOR);

    await expect(started).rejects.toBeInstanceOf(NotFoundException);
    await expect(started).rejects.toThrow(/Create the identity or run an HR sync first/);
    expect(triggerOnboarding).not.toHaveBeenCalled();
  });

  it('starts the run in the name of the authenticated user', async () => {
    findIdentityByEmail.mockResolvedValue({ _id: ID, profile: { email: EMAIL } });

    await controller.startWorkflow({ email: EMAIL }, OPERATOR);
    await controller.startWorkflow({ email: EMAIL }, { ...OPERATOR, email: '' });

    expect(triggerOnboarding.mock.calls.map((call) => call.slice(1))).toEqual([
      [
        { person: { actor: 'ops@corp.example', roles: ['operator'] }, checkAtStart: true },
        { requestedBy: 'ops@corp.example' },
      ],
      [
        { person: { actor: 'u-ops', roles: ['operator'] }, checkAtStart: true },
        { requestedBy: 'u-ops' },
      ],
    ]);
  });

  // The run can create admin accounts and grant their roles: the service refuses it (403) when
  // the requester's roles may not create one of its tiers by hand (OnboardingTierCheckService)
  it('passes the 403 of a run whose admin tier the roles may not create, and answers nothing else', async () => {
    findIdentityByEmail.mockResolvedValue({ _id: ID, profile: { email: EMAIL } });
    triggerOnboarding.mockRejectedValue(
      new ForbiddenException(
        'Onboarding not started: the policies give this person a TIER_0 admin account, ...',
      ),
    );

    await expect(controller.startWorkflow({ email: EMAIL }, OPERATOR)).rejects.toBeInstanceOf(
      ForbiddenException,
    );
  });
});

describe('OnboardingController.getStatus', () => {
  it('maps FETCH_USERS step to non-zero progress percentage (P7-15)', async () => {
    const getWorkflowHandle = jest.fn().mockReturnValue({
      describe: jest.fn().mockResolvedValue({
        status: { name: 'RUNNING' },
        startTime: new Date('2026-12-01T10:00:00Z'),
        memo: { tenantId: { payloads: [{ data: Buffer.from(JSON.stringify('default')) }] } },
        searchAttributes: { TenantId: ['default'] },
      }),
      query: jest.fn().mockResolvedValue('FETCH_USERS'),
    });
    const controller = new OnboardingController(
      {
        getTemporalClient: () => ({ workflow: { getHandle: getWorkflowHandle } }),
      } as unknown as OnboardingService,
      {} as unknown as IdentityService,
      {} as unknown as AdminTierChangeCheckService,
    );

    const status = await withTenantContext('default', () =>
      controller.getStatus(`t-default-onboard-${ID}`),
    );
    expect(status.currentStep).toBe('FETCH_USERS');
    expect(status.percent).toBeGreaterThan(25);
    expect(status.percent).toBeLessThan(55);
  });
});
