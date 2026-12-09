/**
 * An identity provider's deactivation through inbound SCIM (DELETE, PATCH or PUT with
 * active=false), on in-memory MongoDB with the real mutation and query services and the real
 * controller: the deactivation is stored with the status in one write (metadata.idpDeactivation)
 * and then reported as identity.idp_deactivated, which the leavers module raises for approval.
 * A repeat for a person whose signal is settled stores and reports nothing. A reactivation the
 * identity provider reports clears a marker still stored, so the leavers sweep (real
 * LeaverIdpSignalService and LeaverIdpSweepService) never raises an old deactivation later.
 */
import { Test, TestingModule } from '@nestjs/testing';
import { ConfigModule } from '@nestjs/config';
import { MongooseModule, getModelToken } from '@nestjs/mongoose';
import { isNamedAsLinkedAdmin } from '../identity/linked-admin-identities';
import type { Request } from 'express';
import mongoose, { Model } from 'mongoose';
import { tenantPlugin } from '@infrastructure/multi-tenancy/tenant.plugin';
import { withTenantContext } from '@infrastructure/multi-tenancy/tenant-context.helper';
import { CorrelationHashService } from '@infrastructure/services/correlation-hash.service';
import { LoggerFactoryService } from '@infrastructure/observability/contextual-logger.service';
import { DomainEventEmitterService } from '@infrastructure/events/event-emitter.service';
import { DomainEventType } from '@infrastructure/events/event-types';
import { SCIM_SCHEMAS } from '@shared/scim';
import { createMockLoggerFactory, createMockEventEmitter, closeTestDb, testDbUri } from '@testing';
import { IdentityMutationService } from '../identity/identity-mutation.service';
import { IdentityCorrelationService } from '../identity/identity-correlation.service';
import { IdentityQueryService } from '../identity/identity-query.service';
import { IdentityOnionService } from '../identity/identity-onion.service';
import { IdentityDeletedMatchService } from '../identity/identity-deleted-match.service';
import type { IdentityService } from '../identity/identity.service';
import { Identity, IdentitySchema, IdentityDocument } from '../identity/schemas/identity.schema';
import { ReconciliationService } from '../identity/reconciliation.service';
import { ReconciliationConfigService } from '../identity/reconciliation-config.service';
import { CorrelationRuleEngine } from '../identity/correlation/correlation-rule.engine';
import { CorrelationConfigService } from '../correlation-config/correlation-config.service';
import { LeaverPolicy, LeaverPolicySchema } from '../leavers/schemas/leaver-policy.schema';
import { LeaverEvent, LeaverEventSchema } from '../leavers/schemas/leaver-event.schema';
import { LeaverBatch, LeaverBatchSchema } from '../leavers/schemas/leaver-batch.schema';
import {
  OffboardingRecord,
  OffboardingRecordSchema,
} from '../leavers/schemas/offboarding-record.schema';
import { LeaverIdpSignalService } from '../leavers/leaver-idp-signal.service';
import { LeaverIdpSweepService } from '../leavers/leaver-idp-sweep.service';
import { LeaverExecutionService } from '../leavers/leaver-execution.service';
import { TenantStatusService } from '@infrastructure/multi-tenancy/tenant-status.service';
import { UserStatus } from '@shared/dtos/standard-user.dto';
import { ScimUsersController } from './scim-users.controller';
import { ScimInboundMapper } from './scim-inbound.mapper';
import { ScimFilterService } from './scim-filter.service';

mongoose.plugin(tenantPlugin);

const TENANT = 'tenant-a';
const req = { get: () => 'localhost:3004', protocol: 'http', headers: {} } as unknown as Request;

describe('SCIM deactivation (MongoDB)', () => {
  let moduleRef: TestingModule;
  let scim: ScimUsersController;
  let identityModel: Model<IdentityDocument>;
  let mutation: IdentityMutationService;
  let sweep: LeaverIdpSweepService;
  let leaverEventModel: Model<unknown>;
  const events = createMockEventEmitter();

  beforeAll(async () => {
    const { factory: loggerFactory } = createMockLoggerFactory();
    moduleRef = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({ isGlobal: true }),
        MongooseModule.forRoot(testDbUri()),
        MongooseModule.forFeature([
          { name: Identity.name, schema: IdentitySchema },
          { name: LeaverPolicy.name, schema: LeaverPolicySchema },
          { name: LeaverEvent.name, schema: LeaverEventSchema },
          { name: LeaverBatch.name, schema: LeaverBatchSchema },
          { name: OffboardingRecord.name, schema: OffboardingRecordSchema },
        ]),
      ],
      providers: [
        IdentityMutationService,
        IdentityCorrelationService,
        IdentityQueryService,
        IdentityOnionService,
        IdentityDeletedMatchService,
        ReconciliationService,
        CorrelationRuleEngine,
        CorrelationHashService,
        {
          provide: ReconciliationConfigService,
          useValue: {
            getConfig: jest.fn().mockResolvedValue(null),
            getHrSourceTags: jest.fn().mockResolvedValue([]),
          },
        },
        {
          provide: CorrelationConfigService,
          useValue: {
            getCorrelationConfig: jest.fn().mockResolvedValue({
              rules: [{ strategy: 'email' }],
              conflictAction: 'review',
              confidenceThreshold: 0.7,
            }),
            getPrimaryHrSourceName: jest.fn().mockResolvedValue(null),
            getHrPriorityConfig: jest.fn().mockResolvedValue(null),
            getHrPriorityFromBlueprint: jest.fn().mockResolvedValue(null),
            getHrConnectorsWithPriorityFromBlueprint: jest.fn().mockResolvedValue([]),
            getInstalledHrConnectorsWithPriority: jest.fn().mockResolvedValue([]),
            isHrSourceName: jest.fn().mockResolvedValue(false),
          },
        },
        { provide: LoggerFactoryService, useValue: loggerFactory },
        { provide: DomainEventEmitterService, useValue: events },
        LeaverIdpSignalService,
        LeaverIdpSweepService,
        {
          provide: LeaverExecutionService,
          useValue: { startQueued: jest.fn().mockResolvedValue(0) },
        },
        { provide: TenantStatusService, useValue: { isActive: jest.fn().mockResolvedValue(true) } },
      ],
    }).compile();
    mutation = moduleRef.get(IdentityMutationService);
    sweep = moduleRef.get(LeaverIdpSweepService);
    leaverEventModel = moduleRef.get(getModelToken(LeaverEvent.name));
    const query = moduleRef.get(IdentityQueryService);
    // The controller without its guard (SCIM token), on the facade's calls it makes
    const identityService = {
      findById: (id: string) => query.findById(id),
      findIdentityById: (id: string) => moduleRef.get(IdentityOnionService).findIdentityById(id),
      findAllPaginated: (...args: Parameters<IdentityQueryService['findAllPaginated']>) =>
        query.findAllPaginated(...args),
      create: (...args: Parameters<IdentityMutationService['create']>) => mutation.create(...args),
      update: (...args: Parameters<IdentityMutationService['update']>) => mutation.update(...args),
      isNamedAsLinkedAdmin: (id: string, tenantId: string) =>
        isNamedAsLinkedAdmin(moduleRef.get(getModelToken(Identity.name)), id, tenantId),
    } as unknown as IdentityService;
    scim = new ScimUsersController(
      identityService,
      new ScimInboundMapper(),
      new ScimFilterService(),
      events as unknown as DomainEventEmitterService,
    );
    identityModel = moduleRef.get(getModelToken(Identity.name));
  });

  beforeEach(() => {
    events.emit.mockClear();
  });

  afterEach(async () => {
    await identityModel.deleteMany({}, { skipTenantScope: true });
    await leaverEventModel.deleteMany({}, { skipTenantScope: true });
    await moduleRef
      .get<Model<unknown>>(getModelToken(LeaverBatch.name))
      .deleteMany({}, { skipTenantScope: true });
  });

  afterAll(async () => {
    await moduleRef.close();
    await closeTestDb();
  });

  const seed = async (
    status: string,
    extra: { killSwitch?: { held?: string }; marker?: { at: Date; operation: string } } = {},
  ) =>
    String(
      (
        await identityModel.create({
          tenantId: TENANT,
          profile: {
            email: 'ada@corp.example',
            firstName: 'Ada',
            lastName: 'Lovelace',
            status: extra.killSwitch ? 'SUSPENDED' : status,
          },
          ...(extra.killSwitch ? { controls: { isLoginDisabled: true } } : {}),
          sources: [],
          metadata: {
            version: 1,
            ...(extra.killSwitch?.held ? { statusUnderKillSwitch: extra.killSwitch.held } : {}),
            ...(extra.marker ? { idpDeactivation: extra.marker } : {}),
          },
        })
      )._id,
    );
  const stored = async (id: string) =>
    (await identityModel
      .findById(id)
      .setOptions({ skipTenantScope: true })
      .lean()
      .exec()) as unknown as {
      profile: { status: string };
      metadata: {
        statusUnderKillSwitch?: string;
        idpDeactivation?: { at: Date; operation: string };
      };
    };
  const reports = () =>
    events.emit.mock.calls.filter(([type]) => type === DomainEventType.IDENTITY_IDP_DEACTIVATED);
  const activeOp = (value: boolean) => ({
    schemas: [SCIM_SCHEMAS.PATCH_OP],
    Operations: [{ op: 'replace', path: 'active', value }],
  });
  const putBody = (extra: Record<string, unknown> = {}) => ({
    schemas: [SCIM_SCHEMAS.USER],
    userName: 'ada@corp.example',
    name: { givenName: 'Ada', familyName: 'Lovelace' },
    ...extra,
  });
  const inTenant = <T>(fn: () => Promise<T>) => withTenantContext(TENANT, fn);

  it('DELETE stores the deactivation with the status and reports it', async () => {
    const id = await seed('ACTIVE');

    await inTenant(() => scim.delete(id));

    const doc = await stored(id);
    expect(doc.profile.status).toBe('INACTIVE');
    expect(doc.metadata.idpDeactivation).toEqual({ at: expect.any(Date), operation: 'delete' });
    expect(reports()).toEqual([
      [
        DomainEventType.IDENTITY_IDP_DEACTIVATED,
        id,
        {
          identityId: id,
          operation: 'delete',
          deactivatedAt: doc.metadata.idpDeactivation!.at.toISOString(),
        },
        { actor: 'scim-inbound' },
      ],
    ]);
  });

  it('PATCH active=false and PUT active=false store and report it', async () => {
    const patched = await seed('ACTIVE');
    await inTenant(() => scim.patch(patched, activeOp(false), req));
    await identityModel.deleteMany({}, { skipTenantScope: true });
    const put = await seed('PENDING');
    await inTenant(() => scim.replace(put, putBody({ active: false }), req));

    expect(
      reports().map(([, id, payload]) => [id, (payload as { operation: string }).operation]),
    ).toEqual([
      [patched, 'patch'],
      [put, 'put'],
    ]);
    const doc = await stored(put);
    expect(doc.profile.status).toBe('INACTIVE');
    expect(doc.metadata.idpDeactivation?.operation).toBe('put');
  });

  it('a repeat for a person whose signal is settled stores nothing and reports nothing', async () => {
    const id = await seed('INACTIVE');

    await inTenant(() => scim.delete(id));
    await inTenant(() => scim.patch(id, activeOp(false), req));
    await inTenant(() => scim.replace(id, putBody({ active: false }), req));

    expect((await stored(id)).metadata.idpDeactivation).toBeUndefined();
    expect(reports()).toEqual([]);
  });

  it('a repeat while the signal is still owed reports the stored deactivation again', async () => {
    const at = new Date('2026-11-30T08:00:00.000Z');
    const id = await seed('INACTIVE', { marker: { at, operation: 'patch' } });

    await inTenant(() => scim.delete(id));

    expect((await stored(id)).metadata.idpDeactivation).toEqual({ at, operation: 'patch' });
    expect(reports().map(([, , payload]) => payload)).toEqual([
      { identityId: id, operation: 'patch', deactivatedAt: at.toISOString() },
    ]);
  });

  it('under the kill switch the held status decides', async () => {
    const active = await seed('ACTIVE', { killSwitch: { held: 'ACTIVE' } });
    await inTenant(() => scim.delete(active));

    const doc = await stored(active);
    expect(doc.profile.status).toBe('SUSPENDED');
    expect(doc.metadata.statusUnderKillSwitch).toBe('INACTIVE');
    expect(doc.metadata.idpDeactivation).toEqual({ at: expect.any(Date), operation: 'delete' });
    expect(reports()).toHaveLength(1);

    await identityModel.deleteMany({}, { skipTenantScope: true });
    events.emit.mockClear();
    const inactive = await seed('INACTIVE', { killSwitch: { held: 'INACTIVE' } });
    await inTenant(() => scim.delete(inactive));

    expect((await stored(inactive)).metadata.idpDeactivation).toBeUndefined();
    expect(reports()).toEqual([]);
  });

  it('reports nothing for active=true, for a change of another attribute, or for a PUT without active=false, also while a marker is set', async () => {
    const marker = { at: new Date('2026-11-30T08:00:00.000Z'), operation: 'delete' };
    const id = await seed('INACTIVE', { marker });

    await inTenant(() =>
      scim.patch(
        id,
        {
          schemas: [SCIM_SCHEMAS.PATCH_OP],
          Operations: [{ op: 'replace', path: 'name.givenName', value: 'Augusta' }],
        },
        req,
      ),
    );
    // A PUT without active=false: the user is active (RFC 7643), so this one reactivates
    await inTenant(() => scim.replace(id, putBody({ title: 'Analyst' }), req));
    await inTenant(() => scim.patch(id, activeOp(true), req));

    expect(reports()).toEqual([]);
    expect((await stored(id)).profile.status).toBe('ACTIVE');
  });

  describe('a reactivation by the identity provider', () => {
    const leaverEvents = () =>
      leaverEventModel
        .find({})
        .setOptions({ skipTenantScope: true })
        .lean()
        .exec() as unknown as Promise<Array<{ identityId: string; effectiveDate: Date }>>;

    it('clears a marker whose report was lost, so a later deactivation by another path raises nothing', async () => {
      const id = await seed('ACTIVE');
      // The report goes nowhere (the emitter is a mock): the marker alone says a signal is owed
      await inTenant(() => scim.delete(id));
      expect((await stored(id)).metadata.idpDeactivation).toBeDefined();

      await inTenant(() => scim.patch(id, activeOp(true), req));
      expect((await stored(id)).metadata.idpDeactivation).toBeUndefined();

      // An admin sets the person INACTIVE in the console: no SCIM operation, no IdP evidence
      await inTenant(() =>
        mutation.update(id, { status: UserStatus.INACTIVE }, 'admin@corp.example'),
      );
      expect((await stored(id)).profile.status).toBe('INACTIVE');

      expect(await sweep.sweep()).toEqual({ raised: 0, started: 0 });
      expect(await leaverEvents()).toEqual([]);
    });

    it('a deactivation after it is a new episode, raised with its own time', async () => {
      const id = await seed('ACTIVE');
      await inTenant(() => scim.delete(id));
      await inTenant(() => scim.patch(id, activeOp(true), req));
      events.emit.mockClear();

      await inTenant(() => scim.patch(id, activeOp(false), req));

      const mark = (await stored(id)).metadata.idpDeactivation!;
      expect(mark.operation).toBe('patch');
      expect(reports().map(([, , payload]) => payload)).toEqual([
        { identityId: id, operation: 'patch', deactivatedAt: mark.at.toISOString() },
      ]);
      expect(await sweep.sweep()).toEqual({ raised: 1, started: 0 });
      expect(await leaverEvents()).toEqual([
        expect.objectContaining({ identityId: id, effectiveDate: mark.at }),
      ]);
    });
  });

  describe('a linked admin identity (PAM owns its state)', () => {
    const adminIdentity = async (extra: Record<string, unknown>, profile = {}) =>
      String(
        (
          await identityModel.create({
            tenantId: TENANT,
            profile: {
              email: 'adm-ada@corp.example',
              firstName: 'Ada',
              lastName: 'Lovelace',
              employmentType: 'ADMIN_ACCOUNT',
              status: 'PENDING',
              ...profile,
            },
            sources: [],
            adminTier: 'TIER_0',
            metadata: { version: 1 },
            ...extra,
          })
        )._id,
      );
    const refusal = async (write: unknown) => {
      const error = (await Promise.resolve(write).then(
        () => undefined,
        (e: unknown) => e,
      )) as { getStatus?: () => number; getResponse?: () => unknown } | undefined;
      return { status: error?.getStatus?.(), body: error?.getResponse?.() };
    };
    const FORBIDDEN = {
      status: 403,
      body: {
        schemas: [SCIM_SCHEMAS.ERROR],
        scimType: undefined,
        detail: expect.stringMatching(
          /privileged admin account managed through privileged access.*cannot be changed through SCIM/,
        ),
        status: '403',
      },
    };

    // Review finding 5 (2026-12-01): onboarding and offboarding take an identity a person's
    // linkedAdminAccounts entry names as that person's admin account, also without a parent link
    // or the PAM profile; SCIM must not write to it either
    it("refuses PATCH, PUT and DELETE of an identity only a person's entry names", async () => {
      const person = await seed('ACTIVE');
      const admin = await adminIdentity(
        {},
        { employmentType: 'FULL_TIME', sourceSystem: 'Manual-Test', status: 'ACTIVE' },
      );
      await inTenant(() =>
        identityModel
          .updateOne(
            { _id: person },
            { $set: { linkedAdminAccounts: [{ identityId: admin, adminTier: 'TIER_0' }] } },
          )
          .exec(),
      );
      const before = await stored(admin);

      expect(await refusal(inTenant(() => scim.delete(admin)))).toEqual(FORBIDDEN);
      expect(await refusal(inTenant(() => scim.patch(admin, activeOp(false), req)))).toEqual(
        FORBIDDEN,
      );
      expect(
        await refusal(
          inTenant(() =>
            scim.replace(admin, putBody({ userName: 'adm-ada@corp.example', active: false }), req),
          ),
        ),
      ).toEqual(FORBIDDEN);
      expect(await stored(admin)).toEqual(before);
    });

    it.each([
      ['its parentIdentityId', true, {}],
      [
        'its PAM profile (ADMIN_ACCOUNT from euroid-pam) alone',
        false,
        { sourceSystem: 'euroid-pam' },
      ],
    ])(
      'refuses PATCH, PUT and DELETE (403, SCIM error) and changes nothing, told by %s',
      async (_by, linked, profile) => {
        const person = await seed('ACTIVE');
        const admin = await adminIdentity(linked ? { parentIdentityId: person } : {}, profile);
        const before = await stored(admin);

        expect(await refusal(inTenant(() => scim.delete(admin)))).toEqual(FORBIDDEN);
        expect(await refusal(inTenant(() => scim.patch(admin, activeOp(true), req)))).toEqual(
          FORBIDDEN,
        );
        expect(
          await refusal(
            inTenant(() =>
              scim.replace(admin, putBody({ userName: 'adm-ada@corp.example', active: true }), req),
            ),
          ),
        ).toEqual(FORBIDDEN);

        // Nothing written: no reactivation outside a session, no deactivation, no marker
        expect(await stored(admin)).toEqual(before);
        expect(reports()).toEqual([]);
        expect(await sweep.sweep()).toEqual({ raised: 0, started: 0 });
      },
    );

    it('stays readable: list, filter and get answer it as before', async () => {
      const person = await seed('ACTIVE');
      const admin = await adminIdentity({ parentIdentityId: person });

      const listed = await inTenant(() => scim.list(req));
      const filtered = await inTenant(() =>
        scim.list(req, undefined, undefined, 'userName eq "adm-ada@corp.example"'),
      );
      const got = await inTenant(() => scim.getById(admin, req));

      expect(listed.Resources.map((r) => r.id)).toContain(admin);
      expect(filtered.Resources.map((r) => r.id)).toEqual([admin]);
      expect(got.id).toBe(admin);
    });

    it("leaves a platform admin's mirror (ADMIN_ACCOUNT of another source, no parent) writable", async () => {
      const mirror = await adminIdentity({}, { email: 'root@corp.example', status: 'ACTIVE' });

      await inTenant(() => scim.patch(mirror, activeOp(false), req));

      expect((await stored(mirror)).profile.status).toBe(UserStatus.INACTIVE);
    });

    it('refuses POST (403) when email matches or externalId correlates into a linked admin identity', async () => {
      const person = await seed('ACTIVE');
      const admin = await adminIdentity(
        {
          parentIdentityId: person,
          sources: [
            { sourceName: 'scim-inbound', externalId: 'scim-adm-ext-1', sourceRole: 'target' },
          ],
        },
        { email: 'adm-ada@corp.example', status: 'PENDING', sourceUserId: 'scim-adm-ext-1' },
      );
      const before = await stored(admin);

      // Matching userName/email directly
      expect(
        await refusal(
          inTenant(() =>
            scim.create(putBody({ userName: 'adm-ada@corp.example', active: true }), req),
          ),
        ),
      ).toEqual(FORBIDDEN);

      // Different userName/email yet correlating into the admin identity by (SCIM-INBOUND, externalId)
      expect(
        await refusal(
          inTenant(() =>
            scim.create(
              putBody({
                userName: 'hijack-adm@corp.example',
                externalId: 'scim-adm-ext-1',
                active: true,
              }),
              req,
            ),
          ),
        ),
      ).toEqual(FORBIDDEN);

      expect(await stored(admin)).toEqual(before);
    });
  });
});
