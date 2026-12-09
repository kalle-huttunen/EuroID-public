/**
 * The linked admin identities offboarding a person cascades to (in-memory MongoDB, through the
 * Temporal activity): every live admin identity of the person, whether it points at the person
 * (`parentIdentityId`) or the person's `linkedAdminAccounts` entry names it, in the person's tenant
 * only, oldest first, with its email (the child offboarding's input). Each one's running
 * privileged session is told to end first, so no session enables an account the offboarding
 * removes. An entry that names another person's admin identity (its parentIdentityId) leaves that
 * identity alone and is put on record as a warning audit entry with both identity ids.
 */
import { ForbiddenException, NotFoundException } from '@nestjs/common';
import mongoose, { Model } from 'mongoose';
import { tenantPlugin } from '@infrastructure/multi-tenancy/tenant.plugin';
import { withTenantContext } from '@infrastructure/multi-tenancy/tenant-context.helper';
import type { DomainEventEmitterService } from '@infrastructure/events/event-emitter.service';
import type { LoggerFactoryService } from '@infrastructure/observability/contextual-logger.service';
import type { PamConfig } from '@infrastructure/config/pam.config';
import { UserStatus } from '@shared/dtos/standard-user.dto';
import {
  connectTestDb,
  clearTestDb,
  closeTestDb,
  createMockEventEmitter,
  createMockLoggerFactory,
} from '@testing';
import {
  Identity,
  IdentitySchema,
  type IdentityDocument,
} from '../identity/schemas/identity.schema';
import type { IdentityService } from '../identity/identity.service';
import { PrivilegedAccessActivities } from '../../activities/privileged-access.activities';
import { PrivilegedAccessService } from './privileged-access.service';
import type { PrivilegedSessionService } from './privileged-session.service';
import { PamSessionStateService } from './pam-session-state.service';
import type { PamSessionService } from './pam-session.service';
import type { AuditService } from '../audit/audit.service';

mongoose.plugin(tenantPlugin);

const TENANT = 'tenant-a';
const OTHER_TENANT = 'tenant-b';

describe('getLinkedAdminIdentities (MongoDB)', () => {
  let identityModel: Model<IdentityDocument>;
  let activities: PrivilegedAccessActivities;
  const sessions = { endIfRunning: jest.fn().mockResolvedValue(false) };
  const audit = { log: jest.fn().mockResolvedValue({}) };

  beforeAll(async () => {
    await connectTestDb();
    identityModel = (mongoose.models[Identity.name] ??
      mongoose.model(Identity.name, IdentitySchema)) as unknown as Model<IdentityDocument>;
    await identityModel.syncIndexes();
    activities = new PrivilegedAccessActivities(
      new PrivilegedAccessService(
        identityModel,
        {} as IdentityService,
        createMockEventEmitter() as unknown as DomainEventEmitterService,
        createMockLoggerFactory().factory as unknown as LoggerFactoryService,
        {} as PamConfig,
        {} as PrivilegedSessionService,
      ),
      {} as PamSessionStateService,
      sessions as unknown as PamSessionService,
      audit as unknown as AuditService,
    );
  });

  afterEach(async () => {
    sessions.endIfRunning.mockClear();
    audit.log.mockClear();
    await clearTestDb();
  });

  afterAll(async () => {
    await closeTestDb();
  });

  const identity = (tenantId: string, email: string, extra: Record<string, unknown> = {}) =>
    withTenantContext(tenantId, () =>
      identityModel.create({
        tenantId,
        profile: { firstName: 'Eero', lastName: 'Admin', email, status: UserStatus.ACTIVE },
        sources: [],
        ...extra,
      }),
    );

  it('returns the live admin identities that point at the person or that its entries name', async () => {
    const parent = await identity(TENANT, 'eero@corp.example');
    const parentId = String(parent._id);
    const both = await identity(TENANT, 'adm0-eero@corp.example', { parentIdentityId: parentId });
    const entryOnly = await identity(TENANT, 'adm1-eero@corp.example');
    const pointerOnly = await identity(TENANT, 'adm2-eero@corp.example', {
      parentIdentityId: parentId,
    });
    const deleted = await identity(TENANT, 'adm3-eero@corp.example', {
      parentIdentityId: parentId,
      deletedAt: new Date('2026-11-20T10:00:00Z'),
    });
    // Another tenant's identity is never reached, even when it names the person
    await identity(OTHER_TENANT, 'adm-eero@other.example', { parentIdentityId: parentId });
    await withTenantContext(TENANT, () =>
      identityModel
        .updateOne(
          { _id: parentId },
          {
            $set: {
              linkedAdminAccounts: [both, entryOnly, deleted].map((a, i) => ({
                identityId: String(a._id),
                adminTier: ['TIER_0', 'TIER_1', 'TIER_2'][i],
                status: 'ACTIVE',
              })),
            },
          },
        )
        .exec(),
    );

    const admins = await activities.getLinkedAdminIdentities(parentId, TENANT, 'wf-1');

    expect(admins).toEqual([
      { identityId: String(both._id), email: 'adm0-eero@corp.example' },
      { identityId: String(entryOnly._id), email: 'adm1-eero@corp.example' },
      { identityId: String(pointerOnly._id), email: 'adm2-eero@corp.example' },
    ]);
    // Their running privileged sessions (and the person's own, were it an admin identity) are
    // told to end before the offboarding removes their accounts; the deleted one is left alone
    expect(sessions.endIfRunning.mock.calls).toEqual([
      [parentId, TENANT, 'offboarded'],
      [String(both._id), TENANT, 'offboarded'],
      [String(entryOnly._id), TENANT, 'offboarded'],
      [String(pointerOnly._id), TENANT, 'offboarded'],
    ]);
  });

  it("leaves another person's admin identity alone and puts the broken link on record", async () => {
    const ada = await identity(TENANT, 'ada@corp.example');
    const bob = await identity(TENANT, 'bob@corp.example');
    const adaId = String(ada._id);
    const bobId = String(bob._id);
    const own = await identity(TENANT, 'adm-ada@corp.example', { parentIdentityId: adaId });
    const bobs = await identity(TENANT, 'adm-bob@corp.example', { parentIdentityId: bobId });
    await withTenantContext(TENANT, () =>
      identityModel
        .updateOne(
          { _id: adaId },
          {
            $set: {
              linkedAdminAccounts: [own, bobs].map((a) => ({
                identityId: String(a._id),
                adminTier: 'TIER_0',
                status: 'PENDING',
              })),
            },
          },
        )
        .exec(),
    );

    const admins = await activities.getLinkedAdminIdentities(adaId, TENANT, 'wf-4');
    // The offboarding reads them again right before the delete: the same entry, once on record
    await activities.getLinkedAdminIdentities(adaId, TENANT, 'wf-4');

    expect(admins).toEqual([{ identityId: String(own._id), email: 'adm-ada@corp.example' }]);
    expect(sessions.endIfRunning).not.toHaveBeenCalledWith(String(bobs._id), TENANT, 'offboarded');
    expect(audit.log).toHaveBeenCalledTimes(2);
    const [entry] = audit.log.mock.calls[0] as [Record<string, unknown>];
    expect(entry).toMatchObject({
      severity: 'warning',
      resourceType: 'identity',
      resourceId: adaId,
      tenantId: TENANT,
      payload: {
        metadata: {
          adminIdentityId: String(bobs._id),
          adminParentIdentityId: bobId,
          // Named for what it holds: the correlation id the offboarding passes (review finding 7)
          correlationId: 'wf-4',
        },
      },
    });
    // One entry per offboarding and admin identity: the audit log keeps the first of an eventId
    expect(audit.log.mock.calls[1][0]).toEqual(entry);
    expect(entry.eventId).toEqual(expect.stringContaining(String(bobs._id)));
    // Identity ids only, no address or name
    expect(JSON.stringify(entry)).not.toMatch(/@|Eero/);
  });

  it('still returns them when a session cannot be told to end (best effort)', async () => {
    const parent = await identity(TENANT, 'ida@corp.example');
    const admin = await identity(TENANT, 'adm-ida@corp.example', {
      parentIdentityId: String(parent._id),
    });
    sessions.endIfRunning.mockRejectedValueOnce(new Error('Temporal is not connected'));

    await expect(
      activities.getLinkedAdminIdentities(String(parent._id), TENANT, 'wf-3'),
    ).resolves.toEqual([{ identityId: String(admin._id), email: 'adm-ida@corp.example' }]);
    expect(sessions.endIfRunning).toHaveBeenCalledTimes(2);
  });

  it('returns none for a person without linked admin accounts', async () => {
    const parent = await identity(TENANT, 'ada@corp.example');

    await expect(
      activities.getLinkedAdminIdentities(String(parent._id), TENANT, 'wf-2'),
    ).resolves.toEqual([]);
    expect(audit.log).not.toHaveBeenCalled();
  });
});

/**
 * A privileged session of an admin identity a person's entry names without a parent link
 * (FOLLOWUPS 2026-12-02, D11): onboarding, offboarding, the mover and SCIM take such an identity
 * as the person's (ownsLinkedAdmin), so its session must follow the same owner.
 */
describe('privileged sessions of an admin identity its owner names (MongoDB)', () => {
  let identityModel: Model<IdentityDocument>;
  let service: PrivilegedAccessService;
  const sessions = {
    activate: jest.fn().mockResolvedValue({ status: 'ACTIVE' }),
    deactivate: jest.fn().mockResolvedValue({ status: 'INACTIVE' }),
  };

  beforeAll(async () => {
    await connectTestDb();
    identityModel = (mongoose.models[Identity.name] ??
      mongoose.model(Identity.name, IdentitySchema)) as unknown as Model<IdentityDocument>;
    service = new PrivilegedAccessService(
      identityModel,
      {} as IdentityService,
      createMockEventEmitter() as unknown as DomainEventEmitterService,
      createMockLoggerFactory().factory as unknown as LoggerFactoryService,
      { tier0MaxHours: 8, tier1MaxHours: 24, tier2MaxHours: 72 } as PamConfig,
      sessions as unknown as PrivilegedSessionService,
    );
  });

  afterEach(async () => {
    sessions.activate.mockClear();
    sessions.deactivate.mockClear();
    await clearTestDb();
  });

  afterAll(async () => {
    await closeTestDb();
  });

  const create = (tenantId: string, email: string, extra: Record<string, unknown> = {}) =>
    withTenantContext(tenantId, async () =>
      String(
        (
          await identityModel.create({
            tenantId,
            profile: { firstName: 'Eero', lastName: 'Admin', email, status: UserStatus.ACTIVE },
            sources: [],
            ...extra,
          })
        )._id,
      ),
    );
  const pamAdmin = (tenantId: string, email: string, extra: Record<string, unknown> = {}) =>
    create(tenantId, email, {
      profile: {
        firstName: 'Eero',
        lastName: 'Admin',
        email,
        status: UserStatus.PENDING,
        employmentType: 'ADMIN_ACCOUNT',
        sourceSystem: 'euroid-pam',
      },
      ...extra,
    });
  const name = (personId: string, adminId: string, adminTier = 'TIER_1', tenantId = TENANT) =>
    withTenantContext(tenantId, () =>
      identityModel
        .updateOne(
          { _id: personId },
          { $push: { linkedAdminAccounts: { identityId: adminId, adminTier, status: 'PENDING' } } },
        )
        .exec(),
    );
  const inTenant = <T>(fn: () => Promise<T>) => withTenantContext(TENANT, fn);

  it('the person activates an admin identity their entry names without a parent link', async () => {
    const personId = await create(TENANT, 'eero@corp.example');
    const adminId = await pamAdmin(TENANT, 'adm-eero@corp.example');
    await name(personId, adminId);

    await inTenant(() => service.activateAdminAccount(adminId, personId, []));

    expect(sessions.activate).toHaveBeenCalledWith(adminId, personId, expect.any(Number), TENANT);
  });

  it("deactivates it, and the session's end closes the owner's entry", async () => {
    const personId = await create(TENANT, 'eero@corp.example');
    const adminId = await pamAdmin(TENANT, 'adm-eero@corp.example');
    await name(personId, adminId);
    await inTenant(() =>
      identityModel
        .updateOne(
          { _id: personId, 'linkedAdminAccounts.identityId': adminId },
          { $set: { 'linkedAdminAccounts.$.status': 'ACTIVE' } },
        )
        .exec(),
    );

    await inTenant(() => service.deactivateAdminAccount(adminId, personId, []));
    expect(sessions.deactivate).toHaveBeenCalledWith(adminId, personId, TENANT, 'deactivated');

    const state = new PamSessionStateService(
      identityModel,
      createMockEventEmitter() as unknown as DomainEventEmitterService,
      createMockLoggerFactory().factory as unknown as LoggerFactoryService,
    );
    await inTenant(() =>
      state.recordEnded(adminId, { reason: 'deactivated', failures: [] }, TENANT),
    );
    const person = await inTenant(() => identityModel.findById(personId).lean().exec());
    expect(person!.linkedAdminAccounts![0].status).toBe('INACTIVE');
  });

  it('refuses the person for an admin identity whose parent link names someone else, whatever their entry says', async () => {
    const personId = await create(TENANT, 'eero@corp.example');
    const otherId = await create(TENANT, 'other@corp.example');
    const adminId = await pamAdmin(TENANT, 'adm-other@corp.example', { parentIdentityId: otherId });
    await name(personId, adminId);

    const error = await Promise.resolve(
      inTenant(() => service.activateAdminAccount(adminId, personId, [])),
    ).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(ForbiddenException);
    expect(sessions.activate).not.toHaveBeenCalled();
  });

  it("finds no owner when two people's entries name it (404)", async () => {
    const personId = await create(TENANT, 'eero@corp.example');
    const otherId = await create(TENANT, 'other@corp.example');
    const adminId = await pamAdmin(TENANT, 'adm-eero@corp.example');
    await name(personId, adminId);
    await name(otherId, adminId);

    const error = await Promise.resolve(
      inTenant(() => service.activateAdminAccount(adminId, personId, [])),
    ).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(NotFoundException);
    expect(sessions.activate).not.toHaveBeenCalled();
  });

  it("gives it the session length of the tier its owner's entry names", async () => {
    const personId = await create(TENANT, 'eero@corp.example');
    const adminId = await pamAdmin(TENANT, 'adm-eero@corp.example');
    await name(personId, adminId, 'TIER_0');

    await inTenant(() => service.activateAdminAccount(adminId, personId, []));

    expect(sessions.activate).toHaveBeenCalledWith(adminId, personId, 8 * 60 * 60 * 1000, TENANT);
  });

  it('the Privileged access list shows it under its owner', async () => {
    const personId = await create(TENANT, 'eero@corp.example');
    const adminId = await pamAdmin(TENANT, 'adm-eero@corp.example');
    await name(personId, adminId);

    const list = await inTenant(() => service.listAllAdminAccounts(TENANT));

    expect(list).toEqual([
      expect.objectContaining({
        adminIdentityId: adminId,
        adminEmail: 'adm-eero@corp.example',
        parentIdentityId: personId,
        parentEmail: 'eero@corp.example',
        adminTier: 'TIER_1',
        status: 'PENDING',
        parentDeleted: false,
      }),
    ]);
  });

  it('returns UNTIERED instead of empty string in listAllAdminAccounts when neither admin nor entry sets adminTier', async () => {
    const personId = await create(TENANT, 'eero@corp.example');
    const adminId = await pamAdmin(TENANT, 'adm-eero@corp.example');
    await inTenant(() =>
      identityModel
        .updateOne(
          { _id: personId },
          { $push: { linkedAdminAccounts: { identityId: adminId, status: 'PENDING' } } },
        )
        .exec(),
    );

    const list = await inTenant(() => service.listAllAdminAccounts(TENANT));

    expect(list).toEqual([
      expect.objectContaining({
        adminIdentityId: adminId,
        parentIdentityId: personId,
        adminTier: 'UNTIERED',
      }),
    ]);
  });

  it("keeps tenants apart: an entry of another tenant's person gives no owner", async () => {
    const adminId = await pamAdmin(TENANT, 'adm-eero@corp.example');
    const foreignId = await create(OTHER_TENANT, 'eero@other.example');
    await name(foreignId, adminId, 'TIER_1', OTHER_TENANT);

    const error = await Promise.resolve(
      inTenant(() => service.activateAdminAccount(adminId, foreignId, [])),
    ).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(NotFoundException);
    expect(await inTenant(() => service.listAllAdminAccounts(TENANT))).toEqual([]);
  });

  it("refuses an ordinary person's identity an entry names: no admin account, no owner (404)", async () => {
    const personId = await create(TENANT, 'eero@corp.example');
    const ordinaryId = await create(TENANT, 'colleague@corp.example');
    await name(personId, ordinaryId);

    const runs: Array<() => Promise<unknown>> = [
      () => service.activateAdminAccount(ordinaryId, personId, []),
      () => service.deactivateAdminAccount(ordinaryId, personId, []),
    ];
    for (const run of runs) {
      const error = await Promise.resolve(inTenant(run)).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(NotFoundException);
    }
    expect(sessions.activate).not.toHaveBeenCalled();
    expect(sessions.deactivate).not.toHaveBeenCalled();
  });
});
