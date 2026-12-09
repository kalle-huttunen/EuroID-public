/**
 * Who may create an admin account of a tier by hand (POST /privileged-access/:parentId/admin-accounts)
 * is the same rule that decides who may start an onboarding run that would create or grant to one
 * (OnboardingTierCheckService): one function, so the two cannot drift.
 */
import { ForbiddenException } from '@nestjs/common';
import { mayCreateAdminTier, adminTierRefusal } from './admin-tier-roles';
import { PrivilegedAccessController } from './privileged-access.controller';
import type { PrivilegedAccessService } from './privileged-access.service';
import type { IdentityService } from '../identity/identity.service';

describe('mayCreateAdminTier', () => {
  it.each([
    ['TIER_0', ['super-admin'], true],
    ['TIER_0', ['policy-admin', 'connector-admin', 'operator'], false],
    ['TIER_1', ['policy-admin'], true],
    ['TIER_1', ['super-admin'], true],
    ['TIER_1', ['connector-admin', 'operator'], false],
    ['TIER_2', ['connector-admin'], true],
    ['TIER_2', ['policy-admin'], true],
    ['TIER_2', ['super-admin'], true],
    ['TIER_2', ['operator', 'viewer'], false],
    // A tier no rule names (the manual route accepts none): super-admin only
    ['TIER_3', ['policy-admin'], false],
    ['TIER_3', ['super-admin'], true],
  ])('%s with %j: %s', (tier, roles, allowed) => {
    expect(mayCreateAdminTier(roles, tier)).toBe(allowed);
  });

  it('names the tier and the roles that may create it', () => {
    expect(adminTierRefusal('TIER_0')).toBe(
      'TIER_0 admin account creation requires the super-admin role.',
    );
    expect(adminTierRefusal('TIER_1')).toBe(
      'TIER_1 admin account creation requires the policy-admin or super-admin role.',
    );
    expect(adminTierRefusal('TIER_2')).toBe(
      'TIER_2 admin account creation requires the connector-admin, policy-admin or super-admin role.',
    );
  });
});

describe('POST /privileged-access/:parentId/admin-accounts uses the rule', () => {
  const create = jest.fn().mockResolvedValue({ _id: 'admin-1' });
  const controller = new PrivilegedAccessController(
    { createLinkedAdminIdentity: create } as unknown as PrivilegedAccessService,
    {} as IdentityService,
  );
  const call = (tier: 'TIER_0' | 'TIER_1' | 'TIER_2', roles: string[]) =>
    controller.createLinkedAdminAccount('parent-1', { adminTier: tier }, {
      sub: 'u-1',
      email: 'op@corp.example',
      roles,
    } as never);

  beforeEach(() => create.mockClear());

  it.each([
    ['TIER_0', ['policy-admin']],
    ['TIER_1', ['connector-admin']],
    ['TIER_2', ['operator']],
  ] as const)('refuses %s to %j with the rule message and creates nothing', async (tier, roles) => {
    expect(() => call(tier, [...roles])).toThrow(new ForbiddenException(adminTierRefusal(tier)));
    expect(create).not.toHaveBeenCalled();
  });

  it('creates when the rule allows', async () => {
    await call('TIER_0', ['super-admin']);
    expect(create).toHaveBeenCalledWith('parent-1', 'TIER_0', undefined, 'op@corp.example');
  });
});
