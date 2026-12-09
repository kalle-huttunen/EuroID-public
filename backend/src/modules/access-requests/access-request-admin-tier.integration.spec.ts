/**
 * An access request whose target is a linked admin identity is accepted only from a requester
 * whose roles could create an admin account of its tier by hand (AdminTierChangeCheckService,
 * admin-tier-roles.ts). Before, an operator could set managerEmail on an admin identity (PATCH
 * /identity/:id) and then request access for it as a "direct report": the MANAGER step counted as
 * approved by the request itself. The approval chain is unchanged. In-memory MongoDB, the real
 * creation service and check; the catalog, SoD and Temporal are stubs.
 */
import { ForbiddenException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { MongooseModule, getModelToken } from '@nestjs/mongoose';
import mongoose, { Model } from 'mongoose';
import { closeTestDb, testDbUri } from '@testing/test-db';
import { tenantPlugin } from '@infrastructure/multi-tenancy/tenant.plugin';
import { withTenantContext } from '@infrastructure/multi-tenancy/tenant-context.helper';
import { TemporalClientProvider } from '@infrastructure/temporal/temporal-client.provider';
import { DomainEventEmitterService } from '@infrastructure/events/event-emitter.service';
import { accessRequestsConfig } from '@infrastructure/config/access-requests.config';
import { IDENTITY_QUERY_PORT } from '@shared/interfaces/identity-query.port';
import { AuditService } from '../audit/audit.service';
import { EntitlementCatalogService } from '../entitlement-catalog/entitlement-catalog.service';
import { AdminTierChangeCheckService } from '../identity/admin-tier-change-check.service';
import {
  Identity,
  IdentitySchema,
  type IdentityDocument,
} from '../identity/schemas/identity.schema';
import { AccessRequest, AccessRequestSchema } from './schemas/access-request.schema';
import type { AccessRequestDocument } from './schemas/access-request.schema';
import { AccessRequestSodService } from './access-request-sod.service';
import { AccessRequestCreationService } from './access-request-creation.service';

mongoose.plugin(tenantPlugin);

const A = 'tenant-a';
const MIA = 'mia.manager@a.example';

describe('Access requests for a linked admin identity (MongoDB)', () => {
  let moduleRef: TestingModule;
  let creation: AccessRequestCreationService;
  let requests: Model<AccessRequestDocument>;
  let identities: Model<IdentityDocument>;
  const workflowStart = jest.fn();
  const audit = { log: jest.fn().mockResolvedValue(undefined) };

  const lean = async (query: Record<string, unknown>) =>
    identities.findOne(query).lean().exec() as Promise<Record<string, unknown> | null>;

  beforeAll(async () => {
    moduleRef = await Test.createTestingModule({
      imports: [
        MongooseModule.forRoot(testDbUri()),
        MongooseModule.forFeature([
          { name: AccessRequest.name, schema: AccessRequestSchema },
          { name: Identity.name, schema: IdentitySchema },
        ]),
      ],
      providers: [
        AccessRequestCreationService,
        AdminTierChangeCheckService,
        { provide: AuditService, useValue: audit },
        {
          provide: AccessRequestSodService,
          useValue: { check: jest.fn().mockResolvedValue({ blockers: [], warnings: [] }) },
        },
        { provide: DomainEventEmitterService, useValue: { emit: jest.fn() } },
        {
          provide: IDENTITY_QUERY_PORT,
          useValue: {
            findById: jest.fn((id: string) => lean({ _id: id })),
            findByEmail: jest.fn((email: string) => lean({ 'profile.email': email })),
          },
        },
        {
          provide: EntitlementCatalogService,
          useValue: {
            findCatalogEntryById: jest.fn(async (_tenantId: string, catalogId: string) => {
              if (catalogId === 'cat-no-native') {
                return {
                  name: 'Missing Native ID',
                  owner: 'fin.owner@a.example',
                  system: 'entra-id',
                  type: 'Group',
                  requestable: true,
                };
              }
              if (catalogId === 'cat-tier0') {
                return {
                  name: 'Global Admins',
                  owner: 'fin.owner@a.example',
                  system: 'entra-id',
                  nativeId: 'native-t0',
                  type: 'DirectoryRole',
                  requestable: true,
                  requiresAdminAccount: true,
                  adminTier: 'TIER_0',
                };
              }
              return {
                name: 'Payables',
                owner: 'fin.owner@a.example',
                system: 'entra-id',
                nativeId: 'native-payables',
                type: 'Group',
                requestable: true,
              };
            }),
          },
        },
        {
          provide: TemporalClientProvider,
          useValue: { getClient: () => ({ workflow: { start: workflowStart } }) },
        },
        { provide: accessRequestsConfig.KEY, useValue: { approvalTimeoutDays: 7 } },
      ],
    }).compile();
    creation = moduleRef.get(AccessRequestCreationService);
    requests = moduleRef.get(getModelToken(AccessRequest.name));
    identities = moduleRef.get(getModelToken(Identity.name));
  });

  beforeEach(async () => {
    workflowStart.mockReset();
    audit.log.mockClear();
    await requests.deleteMany({}).setOptions({ skipTenantScope: true });
    await identities.deleteMany({}).setOptions({ skipTenantScope: true });
  });

  afterAll(async () => {
    await moduleRef.close();
    await closeTestDb();
  });

  const create = (doc: Record<string, unknown>) =>
    withTenantContext(A, async () =>
      String((await identities.create({ tenantId: A, sources: [], ...doc }))._id),
    );

  /** Mia; Rob, her report; Rob's admin identities, whose managerEmail an operator set to Mia. */
  async function seed() {
    const mia = await create({ profile: { firstName: 'Mia', lastName: 'M', email: MIA } });
    const rob = await create({
      profile: { firstName: 'Rob', lastName: 'R', email: 'rob@a.example', managerEmail: MIA },
    });
    const admin = (email: string, adminTier: string) =>
      create({
        profile: {
          firstName: 'Rob',
          lastName: 'Admin',
          email,
          managerEmail: MIA,
          employmentType: 'ADMIN_ACCOUNT',
          sourceSystem: 'euroid-pam',
        },
        parentIdentityId: rob,
        adminTier,
      });
    return {
      mia,
      rob,
      robT1: await admin('adm-rob-t1@a.example', 'TIER_1'),
      robT0: await admin('adm-rob-t0@a.example', 'TIER_0'),
    };
  }

  const ask = (
    requester: { id: string; email: string },
    roles: string[],
    targetIdentityId?: string,
  ) =>
    Promise.resolve(
      withTenantContext(A, async () =>
        creation.createRequest(
          {
            entitlements: [{ catalogEntryId: 'cat-payables', justification: 'quarter close' }],
            ...(targetIdentityId ? { targetIdentityId } : {}),
          },
          requester.id,
          requester.email,
          roles,
        ),
      ),
    );
  const stored = () => requests.countDocuments({}).setOptions({ skipTenantScope: true });

  it("refuses an operator's request for a TIER_1 admin identity: 403, nothing created, audited", async () => {
    const { mia, robT1 } = await seed();

    const error = await ask({ id: mia, email: MIA }, ['operator'], robT1).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(ForbiddenException);
    expect((error as Error).message).toBe(
      'Access request not created: the identity is a TIER_1 admin account, and TIER_1 admin ' +
        'account creation requires the policy-admin or super-admin role. Only a user with that ' +
        'role may request access for it.',
    );
    expect(await stored()).toBe(0);
    expect(workflowStart).not.toHaveBeenCalled();
    expect(audit.log).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'ADMIN_ACCOUNT_REQUEST_REFUSED',
        severity: 'warning',
        actor: MIA,
        resourceId: robT1,
        payload: {
          metadata: {
            identityId: robT1,
            adminTier: 'TIER_1',
            requiredRoles: ['policy-admin', 'super-admin'],
            operation: 'POST /api/v1/access-requests',
          },
        },
      }),
    );
  });

  it('accepts it from a policy-admin for TIER_1 and a super-admin for TIER_0, chain unchanged', async () => {
    const { mia, robT0, robT1 } = await seed();

    expect(
      await ask({ id: mia, email: MIA }, ['policy-admin'], robT0).catch((e: unknown) => e),
    ).toBeInstanceOf(ForbiddenException);

    const t1 = await ask({ id: mia, email: MIA }, ['policy-admin'], robT1);
    const t0 = await ask({ id: mia, email: MIA }, ['super-admin'], robT0);

    for (const doc of [t1, t0]) {
      expect(doc.toObject().approvalSteps.map((s) => [s.approverType, s.status])).toEqual([
        ['MANAGER', 'APPROVED'],
        ['OWNER', 'PENDING'],
      ]);
    }
    expect(await stored()).toBe(2);
  });

  it("leaves an operator's request for an ordinary direct report as it was", async () => {
    const { mia, rob } = await seed();

    await ask({ id: mia, email: MIA }, ['operator'], rob);

    expect(await stored()).toBe(1);
    expect(audit.log).not.toHaveBeenCalled();
  });

  it('applies to a request for oneself made signed in as the admin identity', async () => {
    const { robT1 } = await seed();

    const error = await ask({ id: robT1, email: 'adm-rob-t1@a.example' }, ['operator']).catch(
      (e: unknown) => e,
    );

    expect(error).toBeInstanceOf(ForbiddenException);
    expect(await stored()).toBe(0);
  });

  it('enforces catalog nativeId (P5-24) and requiresAdminAccount/adminTier (P5-12)', async () => {
    const { mia, rob, robT0, robT1 } = await seed();

    await expect(
      withTenantContext(A, () =>
        creation.createRequest(
          {
            entitlements: [{ catalogEntryId: 'cat-no-native', justification: 'need' }],
            targetIdentityId: rob,
          },
          mia,
          MIA,
          ['super-admin'],
        ),
      ),
    ).rejects.toThrow(/native/i);

    await expect(
      withTenantContext(A, () =>
        creation.createRequest(
          {
            entitlements: [{ catalogEntryId: 'cat-tier0', justification: 'need' }],
            targetIdentityId: rob,
          },
          mia,
          MIA,
          ['super-admin'],
        ),
      ),
    ).rejects.toThrow(/admin/i);

    await expect(
      withTenantContext(A, () =>
        creation.createRequest(
          {
            entitlements: [{ catalogEntryId: 'cat-tier0', justification: 'need' }],
            targetIdentityId: robT1,
          },
          mia,
          MIA,
          ['super-admin'],
        ),
      ),
    ).rejects.toThrow(/TIER_0/);

    await expect(
      withTenantContext(A, () =>
        creation.createRequest(
          {
            entitlements: [{ catalogEntryId: 'cat-tier0', justification: 'need' }],
            targetIdentityId: robT0,
          },
          mia,
          MIA,
          ['operator'],
        ),
      ),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });
});
