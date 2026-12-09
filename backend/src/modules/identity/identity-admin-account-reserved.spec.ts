/**
 * The console cannot make an identity into an admin identity (review finding 2, 2026-12-01). A
 * linked admin identity is one PrivilegedAccessService creates: `employmentType: ADMIN_ACCOUNT`
 * from the source `euroid-pam` (isLinkedAdminIdentity). If POST /identity or PATCH /identity/:id
 * could write that pair, an operator could make an identity that counts as an admin account, and
 * the tier rule of POST /privileged-access/:parentId/admin-accounts would not apply to it.
 * So the source is reserved and the admin account type is never set or changed from the console:
 * 400 with a message that points to privileged access, nothing written.
 */
import { BadRequestException } from '@nestjs/common';
import { withTestTenant } from '@testing';
import { UserStatus } from '@shared/dtos/standard-user.dto';
import { IdentityController } from './identity.controller';
import type { IdentityService } from './identity.service';
import type { UserEventService } from './user-event.service';
import type { IdentityEntitlementsService } from './identity-entitlements.service';
import type { DomainEventEmitterService } from '@infrastructure/events/event-emitter.service';
import type { AuditService } from '../audit/audit.service';
import type { AdminTierChangeCheckService } from './admin-tier-change-check.service';
import type { CreateUserDto } from './dtos/create-user.dto';
import type { UpdateUserDto } from './dtos/update-user.dto';

const ID = '64b7f0c2a1b2c3d4e5f60718';
const SUPER_ADMIN = {
  sub: 'u1',
  email: 'root@corp.example',
  name: 'Root',
  roles: ['super-admin'],
  tenantId: 't1',
};

const body = {
  sourceSystem: 'Manual-Test',
  sourceUserId: 'test-1',
  firstName: 'Ada',
  lastName: 'Lovelace',
  email: 'ada@corp.example',
  status: UserStatus.ACTIVE,
} as CreateUserDto;

describe('the admin account type and source are reserved for privileged access', () => {
  const identityService = {
    create: jest.fn().mockResolvedValue({ _id: ID }),
    isHrSource: jest.fn().mockResolvedValue(false),
    findById: jest.fn(),
    updateWithChanges: jest.fn().mockResolvedValue({ user: {}, changedFields: [] }),
  };
  const controller = new IdentityController(
    identityService as unknown as IdentityService,
    {} as UserEventService,
    {} as DomainEventEmitterService,
    {} as AuditService,
    {} as IdentityEntitlementsService,
    { hubWriteGuard: () => ({}) } as unknown as AdminTierChangeCheckService,
  );

  beforeEach(() => jest.clearAllMocks());

  const create = (dto: object) =>
    Promise.resolve(
      withTestTenant(() => controller.create(dto as CreateUserDto, undefined, SUPER_ADMIN)),
    ).then(
      () => undefined,
      (err: unknown) => err,
    );

  const update = (dto: object) =>
    Promise.resolve(
      withTestTenant(() => controller.update(ID, dto as UpdateUserDto, undefined, SUPER_ADMIN)),
    ).then(
      () => undefined,
      (err: unknown) => err,
    );

  it.each([
    ['the source euroid-pam', { sourceSystem: 'euroid-pam' }],
    ['the source in another spelling', { sourceSystem: 'EuroID PAM' }],
    ['the admin account type', { employmentType: 'ADMIN_ACCOUNT' }],
  ])('POST /identity refuses %s, whatever the role', async (_label, overrides) => {
    const err = await create({ ...body, ...overrides });

    expect(err).toBeInstanceOf(BadRequestException);
    expect((err as Error).message).toMatch(/created through privileged access/);
    expect(identityService.create).not.toHaveBeenCalled();
  });

  it('POST /identity creates an identity of another type and source as before', async () => {
    const err = await create({ ...body, employmentType: 'CONTRACTOR' });

    expect(err).toBeUndefined();
    expect(identityService.create).toHaveBeenCalled();
  });

  it('PATCH /identity/:id refuses a body that names the source euroid-pam', async () => {
    identityService.findById.mockResolvedValue({ employmentType: 'FULL_TIME' });

    const err = await update({ sourceSystem: 'euroid-pam', jobTitle: 'Engineer' });

    expect(err).toBeInstanceOf(BadRequestException);
    expect((err as Error).message).toMatch(/created through privileged access/);
    expect(identityService.updateWithChanges).not.toHaveBeenCalled();
  });

  it('PATCH /identity/:id refuses to set the admin account type', async () => {
    identityService.findById.mockResolvedValue({ employmentType: 'FULL_TIME' });

    const err = await update({ employmentType: 'ADMIN_ACCOUNT' });

    expect(err).toBeInstanceOf(BadRequestException);
    expect(identityService.updateWithChanges).not.toHaveBeenCalled();
  });

  it('PATCH /identity/:id refuses to change the type of an admin account', async () => {
    identityService.findById.mockResolvedValue({ employmentType: 'ADMIN_ACCOUNT' });

    const err = await update({ employmentType: 'FULL_TIME' });

    expect(err).toBeInstanceOf(BadRequestException);
    expect((err as Error).message).toMatch(/created through privileged access/);
    expect(identityService.updateWithChanges).not.toHaveBeenCalled();
  });

  it('PATCH /identity/:id lets an admin account keep its type and change another field', async () => {
    identityService.findById.mockResolvedValue({ employmentType: 'ADMIN_ACCOUNT' });

    const err = await update({ employmentType: 'ADMIN_ACCOUNT', jobTitle: 'Engineer' });

    expect(err).toBeUndefined();
    expect(identityService.updateWithChanges).toHaveBeenCalled();
  });

  it('PATCH /identity/:id changes the type of an ordinary identity as before', async () => {
    identityService.findById.mockResolvedValue({ employmentType: 'FULL_TIME' });

    const err = await update({ employmentType: 'CONTRACTOR' });

    expect(err).toBeUndefined();
    expect(identityService.updateWithChanges).toHaveBeenCalled();
  });
});
