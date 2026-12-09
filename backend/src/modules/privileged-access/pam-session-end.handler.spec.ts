import mongoose, { Model } from 'mongoose';
import { tenantPlugin } from '@infrastructure/multi-tenancy/tenant.plugin';
import { withTenantContext } from '@infrastructure/multi-tenancy/tenant-context.helper';
import type { DomainEvent } from '@infrastructure/events/domain-event.interface';
import { DomainEventType } from '@infrastructure/events/event-types';
import type { LoggerFactoryService } from '@infrastructure/observability/contextual-logger.service';
import { clearTestDb, closeTestDb, connectTestDb, createMockLoggerFactory } from '@testing';
import { UserStatus, EmploymentType } from '@shared/dtos/standard-user.dto';
import {
  Identity,
  IdentitySchema,
  type IdentityDocument,
} from '../identity/schemas/identity.schema';
import { PamSessionEndHandler } from './pam-session-end.handler';
import type { PamSessionService } from './pam-session.service';

mongoose.plugin(tenantPlugin);

const TENANT = 'tenant-a';

describe('PamSessionEndHandler (MongoDB)', () => {
  let identities: Model<IdentityDocument>;
  let handler: PamSessionEndHandler;
  const sessions = {
    endIfRunning: jest.fn().mockResolvedValue(false),
    endSession: jest.fn().mockResolvedValue('wf-end'),
  };

  beforeAll(async () => {
    await connectTestDb();
    identities = (mongoose.models[Identity.name] ??
      mongoose.model(Identity.name, IdentitySchema)) as unknown as Model<IdentityDocument>;
    const logger = createMockLoggerFactory().factory as unknown as LoggerFactoryService;
    handler = new PamSessionEndHandler(
      identities,
      sessions as unknown as PamSessionService,
      logger,
    );
  });

  afterEach(async () => {
    jest.clearAllMocks();
    await clearTestDb();
  });

  afterAll(async () => {
    await closeTestDb();
  });

  async function seedParentAndAdmins() {
    return withTenantContext(TENANT, async () => {
      const parent = await identities.create({
        tenantId: TENANT,
        profile: {
          firstName: 'Ada',
          lastName: 'Admin',
          email: 'ada@corp.example',
          status: UserStatus.ACTIVE,
        },
        sources: [],
      });
      const parentId = String(parent._id);
      const admPointer = await identities.create({
        tenantId: TENANT,
        profile: {
          firstName: 'Ada',
          lastName: 'Admin',
          email: 'adm0-ada@corp.example',
          status: UserStatus.ACTIVE,
          employmentType: EmploymentType.ADMIN_ACCOUNT,
        },
        parentIdentityId: parentId,
        pamTargetState: 'enabled',
        sources: [],
      });
      const admEntryOnly = await identities.create({
        tenantId: TENANT,
        profile: {
          firstName: 'Ada',
          lastName: 'Admin',
          email: 'adm1-ada@corp.example',
          status: UserStatus.PENDING,
          employmentType: EmploymentType.ADMIN_ACCOUNT,
        },
        sources: [],
      });
      await identities.updateOne(
        { _id: parentId },
        {
          $set: {
            linkedAdminAccounts: [
              { identityId: String(admPointer._id), adminTier: 'TIER_0', status: 'ACTIVE' },
              { identityId: String(admEntryOnly._id), adminTier: 'TIER_1', status: 'INACTIVE' },
            ],
          },
        },
      );
      return {
        parentId,
        admPointerId: String(admPointer._id),
        admEntryOnlyId: String(admEntryOnly._id),
      };
    });
  }

  it('ends sessions and disables targets for all linked admins when parent becomes SUSPENDED/login-disabled (P6-02)', async () => {
    const { parentId, admPointerId, admEntryOnlyId } = await seedParentAndAdmins();
    await withTenantContext(TENANT, () =>
      identities
        .updateOne(
          { _id: parentId },
          { $set: { 'controls.isLoginDisabled': true, 'profile.status': UserStatus.SUSPENDED } },
        )
        .exec(),
    );

    await handler.onIdentityStatusChanged({
      type: DomainEventType.IDENTITY_STATUS_CHANGED,
      payload: {
        identityId: parentId,
        previousStatus: UserStatus.ACTIVE,
        newStatus: UserStatus.SUSPENDED,
        reason: 'login-disabled',
      },
      metadata: { tenantId: TENANT },
    } as unknown as DomainEvent<never>);

    expect(sessions.endSession.mock.calls.map(([id]) => id).sort()).toEqual(
      [admEntryOnlyId, admPointerId].sort(),
    );
  });

  it('ends sessions and disables targets when IDENTITY_UPDATED updates status to TERMINATED (P6-02)', async () => {
    const { parentId, admPointerId, admEntryOnlyId } = await seedParentAndAdmins();
    await withTenantContext(TENANT, () =>
      identities
        .updateOne({ _id: parentId }, { $set: { 'profile.status': UserStatus.TERMINATED } })
        .exec(),
    );

    await handler.onIdentityUpdated({
      type: DomainEventType.IDENTITY_UPDATED,
      payload: { identityId: parentId, changedFields: ['status'], source: 'ui-editor' },
      metadata: { tenantId: TENANT },
    } as unknown as DomainEvent<never>);

    expect(sessions.endSession.mock.calls.map(([id]) => id).sort()).toEqual(
      [admEntryOnlyId, admPointerId].sort(),
    );
  });
});
