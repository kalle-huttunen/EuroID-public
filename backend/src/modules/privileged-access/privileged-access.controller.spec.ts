import { PrivilegedAccessController } from './privileged-access.controller';
import type { PrivilegedAccessService } from './privileged-access.service';
import type { IdentityService } from '../identity/identity.service';
import type { AuthUser } from '@infrastructure/auth/auth-user.decorator';

describe('PrivilegedAccessController', () => {
  const user = (email: string, roles: string[]): AuthUser => ({
    sub: `u-${email}`,
    name: email,
    email,
    roles,
    tenantId: 'tenant-a',
  });

  function setup(ownIdentityId = 'parent-own') {
    const privilegedAccessService = {
      listAllAdminAccounts: jest.fn().mockResolvedValue([]),
      createLinkedAdminIdentity: jest.fn().mockResolvedValue({ _id: 'adm-1' }),
      activateAdminAccount: jest
        .fn()
        .mockResolvedValue({ state: 'ACTIVE', expiresAt: '2026-12-10T00:00:00Z' }),
      deactivateAdminAccount: jest.fn().mockResolvedValue({ state: 'INACTIVE' }),
    } as unknown as jest.Mocked<PrivilegedAccessService>;
    const identityService = {
      findByEmail: jest.fn().mockResolvedValue(ownIdentityId ? { _id: ownIdentityId } : null),
    } as unknown as jest.Mocked<IdentityService>;
    const controller = new PrivilegedAccessController(privilegedAccessService, identityService);
    return { controller, privilegedAccessService, identityService };
  }

  it('forwards caller identity and roles to listAllAdminAccounts so viewer sees only own accounts', async () => {
    const { controller, privilegedAccessService, identityService } = setup('parent-own');

    await controller.listAllAdminAccounts(user('ada@example.com', ['viewer']));

    expect(identityService.findByEmail).toHaveBeenCalledWith('ada@example.com');
    expect(privilegedAccessService.listAllAdminAccounts).toHaveBeenCalledWith(
      undefined,
      'parent-own',
      ['viewer'],
    );
  });

  it('forwards caller actor on create, activate, and deactivate', async () => {
    const { controller, privilegedAccessService } = setup('parent-own');
    const res = { status: jest.fn() } as never;

    await controller.createLinkedAdminAccount(
      'parent-own',
      { adminTier: 'TIER_1' },
      user('admin@example.com', ['super-admin']),
    );
    expect(privilegedAccessService.createLinkedAdminIdentity).toHaveBeenCalledWith(
      'parent-own',
      'TIER_1',
      undefined,
      'admin@example.com',
    );

    await controller.activateAdminAccount('adm-1', user('ada@example.com', ['viewer']), res);
    expect(privilegedAccessService.activateAdminAccount).toHaveBeenCalledWith(
      'adm-1',
      'parent-own',
      ['viewer'],
      'ada@example.com',
    );

    await controller.deactivateAdminAccount('adm-1', user('ada@example.com', ['viewer']), res);
    expect(privilegedAccessService.deactivateAdminAccount).toHaveBeenCalledWith(
      'adm-1',
      'parent-own',
      ['viewer'],
      'ada@example.com',
    );
  });
});
