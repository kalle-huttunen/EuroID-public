/**
 * Managing a tenant's admin users (the console sign-ins, not managed identities) over HTTP on
 * in-memory MongoDB: a tenant super-admin lists its own tenant's admins with their last sign-in,
 * and nothing that signs anyone in leaves the API (password hashes, MFA secrets and backup codes,
 * refresh token hashes, token versions). A super-admin changes another admin's role (audited). No
 * admin route lets a super-admin lock the tenant out (deactivate or demote themselves, demote the
 * last active super-admin) or act on the deployment's platform admins, and another tenant's id is
 * 404 whatever it is. A password sign-in moves a legacy bcrypt hash to argon2id and refuses a
 * deactivated admin; a refresh token works once, and not once it expired or its admin left. A
 * refresh with the token in its cookie needs no body (main.ts's empty-body middleware).
 */

import {
  CanActivate,
  ExecutionContext,
  INestApplication,
  Injectable,
  NestMiddleware,
} from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { Test, TestingModule } from '@nestjs/testing';
import { ConfigModule } from '@nestjs/config';
import { MongooseModule, getModelToken } from '@nestjs/mongoose';
import { ZodValidationPipe } from '@anatine/zod-nestjs';
import mongoose, { Model, Types } from 'mongoose';
import type { NextFunction, Request, Response } from 'express';
import * as request from 'supertest';
import * as cookieParser from 'cookie-parser';
import * as argon2 from 'argon2';
import * as bcrypt from 'bcryptjs';
import { createHash, randomBytes } from 'crypto';
import { tenantPlugin } from '@infrastructure/multi-tenancy/tenant.plugin';
import {
  MemorySecurityStateStore,
  SECURITY_STATE_STORE,
} from '@infrastructure/cache/security-state.store';
import { TenantContextInterceptor } from '@infrastructure/multi-tenancy/tenant-context.interceptor';
import { CorrelationMiddleware } from '@infrastructure/middleware/correlation.middleware';
import { emptyBodyAsObject } from '@infrastructure/middleware/empty-body.middleware';
import { RolesGuard } from '@infrastructure/auth/roles.guard';
import { TenantGuard } from '@infrastructure/auth/tenant.guard';
import { authConfig } from '@infrastructure/config/auth.config';
import { DomainEventEmitterService } from '@infrastructure/events/event-emitter.service';
import { getEventSchema } from '@infrastructure/events/event-payload-schemas';
import { DomainEventType } from '@infrastructure/events/event-types';
import { Tenant, TenantSchema } from '@infrastructure/multi-tenancy/schemas/tenant.schema';
import { createMockEventEmitter, closeTestDb, testDbUri } from '@testing';
import { MachineIdentitySyncService } from '../identity/machine-identity-sync.service';
import { AdminUsersService } from './admin-users.service';
import { AuthLocalController } from './auth-local.controller';
import { AuthLocalService } from './auth-local.service';
import { InviteService } from './invite.service';
import { MfaController } from './mfa.controller';
import { MfaService } from './mfa.service';
import { AdminUser, AdminUserDocument, AdminUserSchema } from './schemas/admin-user.schema';
import {
  AdminSession,
  AdminSessionDocument,
  AdminSessionSchema,
} from './schemas/admin-session.schema';
import { AdminSessionService } from './admin-session.service';
import { AdminAuthEventsService } from './admin-auth-events.service';

// Register tenant scoping plugin (normally done by TenantModule at import time)
mongoose.plugin(tenantPlugin);

const TENANT_A = 'tenant-a';
const TENANT_B = 'tenant-b';
const PASSWORD = 'ValidPass1!xx';
/** The deployment's platform admin: an account of tenant A named in PLATFORM_ADMIN_USER_IDS. */
const PLATFORM_ADMIN_ID = new Types.ObjectId().toString();

/** Values that sign someone in or prove a second factor: none may reach an answer. */
const SECRETS = {
  passwordHash: '$argon2id$v=19$m=19456,t=2,p=1$c2VjcmV0LXNhbHQ$aGFzaC1vZi1wYXNzd29yZA',
  passwordHistory: ['$argon2id$v=19$m=19456,t=2,p=1$b2xkLXNhbHQ$b2xkLWhhc2gtdmFsdWU'],
  mfaSecret: 'euroid:v2:k1:' + 'A'.repeat(30),
  mfaBackupCodes: ['$2b$10$backupcodehashbackupcodehashbackupcodehashbac'],
  refreshTokenHash: 'a'.repeat(64),
  passwordResetTokenHash: 'b'.repeat(64),
};

/** Test stand-in for JwtAuthGuard: the caller named in x-test-user. */
@Injectable()
class TestAuthGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest();
    const header = req.headers['x-test-user'];
    if (typeof header === 'string') req.user = JSON.parse(header);
    return true;
  }
}

@Injectable()
class RequestContextMiddleware implements NestMiddleware {
  private readonly inner = new CorrelationMiddleware();
  use(req: Request, res: Response, next: NextFunction): void {
    this.inner.use(req, res, next);
  }
}

type Caller = { sub: string; email: string; roles: string[]; tenantId: string };

describe('Admin users (HTTP + in-memory MongoDB)', () => {
  let moduleRef: TestingModule;
  let app: INestApplication;
  let adminModel: Model<AdminUserDocument>;
  let sessionModel: Model<AdminSessionDocument>;
  let events: ReturnType<typeof createMockEventEmitter>;
  let mfa: {
    issueMfaPendingToken: jest.Mock;
    verifyMfaPendingToken: jest.Mock;
    validateCode: jest.Mock;
  };
  let ownerA: Caller;
  let ownerB: Caller;
  let operatorA: Caller;
  let platformAdmin: Caller;

  beforeAll(async () => {
    events = createMockEventEmitter();
    // The MFA step of a sign-in: a pending token names the admin, and the code is accepted.
    mfa = {
      issueMfaPendingToken: jest.fn(
        async (user: { _id: unknown }) => `pending:${String(user._id)}`,
      ),
      verifyMfaPendingToken: jest.fn(async (token: string) => ({ sub: token.split(':')[1] })),
      validateCode: jest.fn().mockResolvedValue(true),
    };

    moduleRef = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({
          isGlobal: true,
          ignoreEnvFile: true,
          load: [() => ({ JWT_SECRET: 't'.repeat(32) })],
        }),
        MongooseModule.forRoot(testDbUri()),
        MongooseModule.forFeature([
          { name: AdminUser.name, schema: AdminUserSchema },
          { name: Tenant.name, schema: TenantSchema },
          { name: AdminSession.name, schema: AdminSessionSchema },
        ]),
      ],
      controllers: [AuthLocalController, MfaController],
      providers: [
        AuthLocalService,
        AdminUsersService,
        AdminSessionService,
        AdminAuthEventsService,
        { provide: DomainEventEmitterService, useValue: events },
        { provide: InviteService, useValue: {} },
        { provide: MachineIdentitySyncService, useValue: {} },
        { provide: MfaService, useValue: mfa },
        { provide: SECURITY_STATE_STORE, useValue: new MemorySecurityStateStore() },
        { provide: authConfig.KEY, useValue: { PLATFORM_ADMIN_USER_IDS: PLATFORM_ADMIN_ID } },
        // Same order as AuthModule: authentication, roles, tenant.
        { provide: APP_GUARD, useClass: TestAuthGuard },
        { provide: APP_GUARD, useClass: RolesGuard },
        { provide: APP_GUARD, useClass: TenantGuard },
      ],
    }).compile();

    app = moduleRef.createNestApplication({ logger: false });
    app.setGlobalPrefix('api/v1');
    const contextMiddleware = new RequestContextMiddleware();
    app.use((req: Request, res: Response, next: NextFunction) =>
      contextMiddleware.use(req, res, next),
    );
    // As main.ts: the auth cookies, and {} for a request without a body
    app.use(cookieParser());
    app.use(emptyBodyAsObject);
    app.useGlobalInterceptors(new TenantContextInterceptor());
    app.useGlobalPipes(new ZodValidationPipe());
    await app.init();

    adminModel = moduleRef.get(getModelToken(AdminUser.name));
    sessionModel = moduleRef.get(getModelToken(AdminSession.name));
  });

  beforeEach(async () => {
    const seed = async (fields: Partial<AdminUser> & { _id?: string }): Promise<Caller> => {
      const doc = await adminModel.create({ ...SECRETS, tokenVersion: 7, ...fields });
      return {
        sub: String(doc._id),
        email: doc.email,
        roles: [doc.role],
        tenantId: doc.tenantId,
      };
    };
    ownerA = await seed({
      email: 'owner@tenant-a.example',
      name: 'Olivia Owner',
      role: 'super-admin',
      tenantId: TENANT_A,
      mfaEnabled: true,
    });
    operatorA = await seed({
      email: 'ops@tenant-a.example',
      name: 'Oscar Operator',
      role: 'operator',
      tenantId: TENANT_A,
      authSource: 'saml',
    });
    await seed({
      email: 'left@tenant-a.example',
      name: 'Lena Left',
      role: 'viewer',
      tenantId: TENANT_A,
      isActive: false,
    });
    platformAdmin = await seed({
      _id: PLATFORM_ADMIN_ID,
      email: 'platform@tenant-a.example',
      name: 'Pat Platform',
      role: 'super-admin',
      tenantId: TENANT_A,
    });
    ownerB = await seed({
      email: 'owner@tenant-b.example',
      name: 'Bob Owner',
      role: 'super-admin',
      tenantId: TENANT_B,
    });
  });

  afterEach(async () => {
    await adminModel.deleteMany({});
    await sessionModel.deleteMany({});
    events.emit.mockClear();
  });

  afterAll(async () => {
    await app.close();
    await closeTestDb();
  });

  const as = (user: object) => ({ 'x-test-user': JSON.stringify(user) });
  const listAs = (caller: Caller) =>
    request(app.getHttpServer()).get('/api/v1/auth/users').set(as(caller));

  describe('GET /auth/users', () => {
    it("lists the caller tenant's admins, sorted by email, with role, status and MFA", async () => {
      const res = await listAs(ownerA).expect(200);

      expect(res.body.map((a: { email: string }) => a.email)).toEqual([
        'left@tenant-a.example',
        'ops@tenant-a.example',
        'owner@tenant-a.example',
        'platform@tenant-a.example',
      ]);
      const byEmail = (email: string) => res.body.find((a: { email: string }) => a.email === email);
      expect(byEmail('owner@tenant-a.example')).toEqual({
        id: ownerA.sub,
        email: 'owner@tenant-a.example',
        name: 'Olivia Owner',
        role: 'super-admin',
        isActive: true,
        mfaEnabled: true,
        authSource: 'local',
        isPlatformAdmin: false,
        createdAt: expect.any(String),
        // Never signed in since it was created.
        lastLoginAt: null,
      });
      expect(byEmail('ops@tenant-a.example')).toMatchObject({
        id: operatorA.sub,
        role: 'operator',
        authSource: 'saml',
        mfaEnabled: false,
      });
      expect(byEmail('left@tenant-a.example')).toMatchObject({ isActive: false });
      // The page must not offer a tenant role's actions on the deployment's platform admin.
      expect(byEmail('platform@tenant-a.example')).toMatchObject({
        id: PLATFORM_ADMIN_ID,
        isPlatformAdmin: true,
      });
    });

    it('answers nothing that signs anyone in or proves a second factor', async () => {
      const res = await listAs(ownerA).expect(200);

      const allowed = [
        'id',
        'email',
        'name',
        'role',
        'isActive',
        'mfaEnabled',
        'authSource',
        'isPlatformAdmin',
        'createdAt',
        'lastLoginAt',
      ];
      for (const admin of res.body) {
        expect(Object.keys(admin).sort()).toEqual([...allowed].sort());
      }
      const text = JSON.stringify(res.body);
      for (const value of [
        SECRETS.passwordHash,
        ...SECRETS.passwordHistory,
        SECRETS.mfaSecret,
        ...SECRETS.mfaBackupCodes,
        SECRETS.refreshTokenHash,
        SECRETS.passwordResetTokenHash,
      ]) {
        expect(text).not.toContain(value);
      }
      expect(text).not.toMatch(/tokenVersion|passwordHash|mfaSecret|refreshToken|passwordReset/);
    });

    it("never lists another tenant's admins", async () => {
      const a = await listAs(ownerA).expect(200);
      expect(a.body.map((u: { email: string }) => u.email)).not.toContain('owner@tenant-b.example');

      const b = await listAs(ownerB).expect(200);
      expect(b.body).toEqual([expect.objectContaining({ id: ownerB.sub, name: 'Bob Owner' })]);
    });

    // Every other admin route needs super-admin too: the list carries every admin's email.
    it('needs super-admin', async () => {
      for (const role of ['operator', 'policy-admin', 'connector-admin', 'viewer']) {
        await listAs({ ...operatorA, roles: [role] }).expect(403);
      }
    });
  });

  describe('lockout and platform admins', () => {
    const revoke = (caller: Caller, id: string) =>
      request(app.getHttpServer()).post(`/api/v1/auth/revoke/${id}`).set(as(caller));
    const setActive = (caller: Caller, id: string, isActive: boolean) =>
      request(app.getHttpServer())
        .patch(`/api/v1/auth/users/${id}`)
        .set(as(caller))
        .send({ isActive });
    const stored = (id: string) => adminModel.findById(id).lean();

    // Only a super-admin deactivates: deactivating yourself is one way the last super-admin could
    // leave the tenant with nobody who can reactivate anyone.
    it('refuses deactivating your own account and leaves it as it was', async () => {
      const res = await setActive(ownerA, ownerA.sub, false).expect(400);

      expect(res.body.message).toBe(
        'You cannot deactivate your own account. Another super-admin can.',
      );
      expect(await stored(ownerA.sub)).toMatchObject({ isActive: true, tokenVersion: 7 });
    });

    it('still deactivates and reactivates another admin of the tenant', async () => {
      await setActive(ownerA, operatorA.sub, false).expect(200);
      expect(await stored(operatorA.sub)).toMatchObject({ isActive: false, tokenVersion: 8 });

      await setActive(ownerA, operatorA.sub, true).expect(200);
      expect(await stored(operatorA.sub)).toMatchObject({ isActive: true });
    });

    // An OIDC super-admin (or the break-glass token) has no admin_users row of its own, so the
    // self check does not stop them deactivating the tenant's only active super-admin.
    it("refuses deactivating the tenant's last active super-admin (409) and leaves it active", async () => {
      await adminModel.updateOne({ _id: platformAdmin.sub }, { $set: { role: 'viewer' } });
      const oidcOwner = {
        sub: 'oidc|owner',
        email: 'sso@example.com',
        roles: ['super-admin'],
        tenantId: TENANT_A,
      };

      const res = await setActive(oidcOwner, ownerA.sub, false).expect(409);

      expect(res.body.message).toBe(
        'This is the last active super-admin of the tenant. Make another admin a super-admin first.',
      );
      expect(await stored(ownerA.sub)).toMatchObject({ isActive: true, tokenVersion: 7 });
    });

    it('keeps an active super-admin when two super-admins deactivate each other at once', async () => {
      const seedOwner = async (email: string) => {
        const doc = await adminModel.create({
          ...SECRETS,
          email,
          name: email,
          role: 'super-admin',
          tenantId: 'tenant-d',
        });
        return { sub: String(doc._id), email, roles: ['super-admin'], tenantId: 'tenant-d' };
      };
      const first = await seedOwner('first@tenant-d.example');
      const second = await seedOwner('second@tenant-d.example');

      const results = await Promise.all([
        setActive(first, second.sub, false),
        setActive(second, first.sub, false),
      ]);

      expect(results.map((r) => r.status).every((s) => s === 200 || s === 409)).toBe(true);
      const owners = await adminModel.countDocuments({
        tenantId: 'tenant-d',
        role: 'super-admin',
        isActive: true,
      });
      expect(owners).toBeGreaterThanOrEqual(1);
    });

    it('lets an admin revoke their own sessions: they are signed out, the account stays', async () => {
      await revoke(ownerA, ownerA.sub).expect(201);

      const after = await stored(ownerA.sub);
      expect(after).toMatchObject({ isActive: true, role: 'super-admin', tokenVersion: 8 });
      expect(after?.refreshTokenHash).toBeUndefined();
    });

    // The account is the deployment's (PLATFORM_ADMIN_USER_IDS), not its tenant's.
    it("refuses a tenant super-admin's revoke, deactivation or reactivation of a platform admin", async () => {
      const res = await revoke(ownerA, platformAdmin.sub).expect(403);
      expect(res.body.message).toMatch(/PLATFORM_ADMIN_USER_IDS/);
      await setActive(ownerA, platformAdmin.sub, false).expect(403);
      await setActive(ownerA, platformAdmin.sub, true).expect(403);

      const after = await stored(platformAdmin.sub);
      expect(after).toMatchObject({ isActive: true, tokenVersion: 7 });
      expect(after?.refreshTokenHash).toBe(SECRETS.refreshTokenHash);
    });

    it('lets a platform admin revoke their own sessions but not deactivate themselves', async () => {
      await revoke(platformAdmin, platformAdmin.sub).expect(201);
      expect(await stored(platformAdmin.sub)).toMatchObject({ tokenVersion: 8 });

      await setActive(platformAdmin, platformAdmin.sub, false).expect(400);
      expect(await stored(platformAdmin.sub)).toMatchObject({ isActive: true });
    });

    it('answers 400 for a revoke whose id is not an ObjectId, and changes nothing', async () => {
      const res = await revoke(ownerA, 'not-an-object-id').expect(400);

      expect(res.body.message).toBe('Invalid ID format: not-an-object-id');
      expect(await stored(ownerA.sub)).toMatchObject({ tokenVersion: 7 });
    });

    it("keeps another tenant's admins out of reach (404)", async () => {
      await revoke(ownerB, operatorA.sub).expect(404);
      await setActive(ownerB, operatorA.sub, false).expect(404);
      // The service itself filters by tenant too (deactivation moved here from AuthLocalService).
      const adminUsers = moduleRef.get(AdminUsersService);
      await expect(
        adminUsers.setActive(operatorA.sub, false, TENANT_B, ownerB.sub),
      ).resolves.toBeNull();

      expect(await stored(operatorA.sub)).toMatchObject({ isActive: true, tokenVersion: 7 });
    });

    // A 403 would tell another tenant's super-admin that the id is on PLATFORM_ADMIN_USER_IDS.
    it("answers 404 for another tenant's platform admin, like for any id of another tenant", async () => {
      const revoked = await revoke(ownerB, platformAdmin.sub).expect(404);
      expect(revoked.body.message).toBe('Admin user not found');
      await setActive(ownerB, platformAdmin.sub, false).expect(404);
      await request(app.getHttpServer())
        .patch(`/api/v1/auth/users/${platformAdmin.sub}`)
        .set(as(ownerB))
        .send({ role: 'viewer' })
        .expect(404);

      expect(await stored(platformAdmin.sub)).toMatchObject({
        isActive: true,
        role: 'super-admin',
        tokenVersion: 7,
      });
    });
  });

  describe('PATCH /auth/users/:id role', () => {
    const setRole = (caller: object, id: string, role: unknown) =>
      request(app.getHttpServer()).patch(`/api/v1/auth/users/${id}`).set(as(caller)).send({ role });
    const roleOf = async (id: string) => (await adminModel.findById(id).lean())?.role;
    const roleChanges = () =>
      events.emit.mock.calls.filter(([type]) => type === DomainEventType.ADMIN_USER_ROLE_CHANGED);
    /** A super-admin of the tenant who signs in through OIDC: no admin_users row of their own. */
    const oidcOwner = (tenantId: string) => ({
      sub: 'oidc|owner',
      email: 'sso.owner@example.com',
      roles: ['super-admin'],
      tenantId,
    });

    it("changes another admin's role, audits it and lists the new role", async () => {
      const res = await setRole(ownerA, operatorA.sub, 'policy-admin').expect(200);

      expect(res.body).toMatchObject({ id: operatorA.sub, role: 'policy-admin' });
      expect(await roleOf(operatorA.sub)).toBe('policy-admin');
      const list = await listAs(ownerA).expect(200);
      expect(list.body.find((a: { id: string }) => a.id === operatorA.sub).role).toBe(
        'policy-admin',
      );
      // One audit entry, with ids and roles only (no email), valid for the emitter's schema.
      expect(roleChanges()).toHaveLength(1);
      const [, aggregateId, payload] = roleChanges()[0];
      expect(aggregateId).toBe(operatorA.sub);
      expect(payload).toEqual({
        adminUserId: operatorA.sub,
        previousRole: 'operator',
        newRole: 'policy-admin',
        changedBy: ownerA.sub,
      });
      expect(
        getEventSchema(DomainEventType.ADMIN_USER_ROLE_CHANGED).safeParse(payload).success,
      ).toBe(true);
    });

    it('changes nothing and audits nothing when the role is the current one', async () => {
      await setRole(ownerA, operatorA.sub, 'operator').expect(200);

      expect(await roleOf(operatorA.sub)).toBe('operator');
      expect(roleChanges()).toHaveLength(0);
    });

    it('lets a super-admin demote another super-admin while one stays active', async () => {
      const coOwner = await adminModel.create({
        ...SECRETS,
        email: 'co-owner@tenant-a.example',
        name: 'Cora Co-owner',
        role: 'super-admin',
        tenantId: TENANT_A,
      });

      await setRole(ownerA, String(coOwner._id), 'viewer').expect(200);

      expect(await roleOf(String(coOwner._id))).toBe('viewer');
    });

    it('refuses changing your own role and leaves it as it was', async () => {
      const res = await setRole(ownerA, ownerA.sub, 'viewer').expect(400);

      expect(res.body.message).toBe('You cannot change your own role. Another super-admin can.');
      expect(await roleOf(ownerA.sub)).toBe('super-admin');
      expect(roleChanges()).toHaveLength(0);
    });

    it("refuses demoting the tenant's last active super-admin (409)", async () => {
      // Tenant B's only active super-admin; a deactivated one does not count.
      await adminModel.create({
        ...SECRETS,
        email: 'gone@tenant-b.example',
        name: 'Gary Gone',
        role: 'super-admin',
        tenantId: TENANT_B,
        isActive: false,
      });

      const res = await setRole(oidcOwner(TENANT_B), ownerB.sub, 'operator').expect(409);

      expect(res.body.message).toBe(
        'This is the last active super-admin of the tenant. Make another admin a super-admin first.',
      );
      expect(await roleOf(ownerB.sub)).toBe('super-admin');
      expect(roleChanges()).toHaveLength(0);
    });

    it('keeps an active super-admin when two super-admins demote each other at once', async () => {
      const seedOwner = async (email: string) => {
        const doc = await adminModel.create({
          ...SECRETS,
          email,
          name: email,
          role: 'super-admin',
          tenantId: 'tenant-c',
        });
        return { sub: String(doc._id), email, roles: ['super-admin'], tenantId: 'tenant-c' };
      };
      const first = await seedOwner('first@tenant-c.example');
      const second = await seedOwner('second@tenant-c.example');

      const results = await Promise.all([
        setRole(first, second.sub, 'viewer'),
        setRole(second, first.sub, 'viewer'),
      ]);

      expect(results.map((r) => r.status).every((s) => s === 200 || s === 409)).toBe(true);
      const owners = await adminModel.countDocuments({
        tenantId: 'tenant-c',
        role: 'super-admin',
        isActive: true,
      });
      expect(owners).toBeGreaterThanOrEqual(1);
      expect(roleChanges()).toHaveLength(results.filter((r) => r.status === 200).length);
    });

    it("refuses a tenant super-admin's change of a platform admin's role (403)", async () => {
      const res = await setRole(ownerA, platformAdmin.sub, 'viewer').expect(403);

      expect(res.body.message).toMatch(/PLATFORM_ADMIN_USER_IDS/);
      expect(await roleOf(platformAdmin.sub)).toBe('super-admin');
    });

    it("keeps another tenant's admin out of reach (404)", async () => {
      await setRole(ownerB, operatorA.sub, 'viewer').expect(404);

      expect(await roleOf(operatorA.sub)).toBe('operator');
    });

    it('accepts only the five tenant roles', async () => {
      for (const role of ['platform-admin', 'admin', '', 42]) {
        await setRole(ownerA, operatorA.sub, role).expect(400);
      }
      expect(await roleOf(operatorA.sub)).toBe('operator');
    });

    it('needs super-admin', async () => {
      await setRole({ ...operatorA, roles: ['policy-admin'] }, operatorA.sub, 'viewer').expect(403);
    });
  });

  describe('last sign-in', () => {
    const lastLoginOf = async (id: string) => (await adminModel.findById(id).lean())?.lastLoginAt;
    const seedWithPassword = async (email: string, mfaEnabled: boolean) => {
      const doc = await adminModel.create({
        email,
        name: email,
        passwordHash: await argon2.hash(PASSWORD, { type: argon2.argon2id }),
        role: 'operator',
        tenantId: TENANT_A,
        mfaEnabled,
      });
      return String(doc._id);
    };
    const signIn = (email: string) =>
      request(app.getHttpServer()).post('/api/v1/auth/login').send({ email, password: PASSWORD });

    it('is recorded when a password sign-in issues a session', async () => {
      const id = await seedWithPassword('pw@tenant-a.example', false);
      const before = Date.now();

      await signIn('pw@tenant-a.example').expect(201);

      const at = await lastLoginOf(id);
      expect(at).toBeInstanceOf(Date);
      expect(at!.getTime()).toBeGreaterThanOrEqual(before - 1000);
      const list = await listAs(ownerA).expect(200);
      expect(list.body.find((a: { id: string }) => a.id === id).lastLoginAt).toBe(
        at!.toISOString(),
      );
    });

    it('waits for the MFA step: the password alone is not a sign-in', async () => {
      const id = await seedWithPassword('mfa@tenant-a.example', true);

      const first = await signIn('mfa@tenant-a.example').expect(201);
      expect(first.body.mfa_required).toBe(true);
      expect(await lastLoginOf(id)).toBeUndefined();

      await request(app.getHttpServer())
        .post('/api/v1/auth/mfa/challenge')
        .send({ mfa_token: first.body.mfa_token, code: '123456' })
        .expect(201);
      expect(await lastLoginOf(id)).toBeInstanceOf(Date);
    });

    // SamlAuthService.exchangeCode issues the session through issueTokensForUser when the code is
    // redeemed, like the MFA challenge (saml-auth.integration.spec.ts covers that call).
    it('is recorded by the session issue that the MFA challenge and the SAML callback share', async () => {
      await moduleRef.get(AuthLocalService).issueTokensForUser(operatorA.sub);

      expect(await lastLoginOf(operatorA.sub)).toBeInstanceOf(Date);
    });

    it('the MFA step starts the session', async () => {
      const id = await seedWithPassword('mfa-session@tenant-a.example', true);

      const first = await signIn('mfa-session@tenant-a.example').expect(201);
      expect(await sessionModel.countDocuments({ adminUserId: id })).toBe(0);

      await request(app.getHttpServer())
        .post('/api/v1/auth/mfa/challenge')
        .send({ mfa_token: first.body.mfa_token, code: '123456' })
        .expect(201);
      expect(await sessionModel.countDocuments({ adminUserId: id })).toBe(1);
    });

    it('is not touched by a failed sign-in or a token refresh', async () => {
      const id = await seedWithPassword('quiet@tenant-a.example', false);

      await request(app.getHttpServer())
        .post('/api/v1/auth/login')
        .send({ email: 'quiet@tenant-a.example', password: 'WrongPass1!xx' })
        .expect(401);
      expect(await lastLoginOf(id)).toBeUndefined();

      const signedIn = await signIn('quiet@tenant-a.example').expect(201);
      const firstAt = (await lastLoginOf(id))!.getTime();
      await new Promise((resolve) => setTimeout(resolve, 20));
      await request(app.getHttpServer())
        .post('/api/v1/auth/refresh')
        .send({ refresh_token: signedIn.body.refresh_token })
        .expect(201);
      expect((await lastLoginOf(id))!.getTime()).toBe(firstAt);
    });
  });

  describe('password sign-in and refresh', () => {
    const http = () => request(app.getHttpServer());
    const signIn = (email: string, password = PASSWORD) =>
      http().post('/api/v1/auth/login').send({ email, password });
    const refresh = (refreshToken: string) =>
      http().post('/api/v1/auth/refresh').send({ refresh_token: refreshToken });
    const seed = async (email: string, passwordHash?: string) => {
      const doc = await adminModel.create({
        email,
        name: email,
        passwordHash: passwordHash ?? (await argon2.hash(PASSWORD, { type: argon2.argon2id })),
        role: 'operator',
        tenantId: TENANT_A,
      });
      return String(doc._id);
    };
    const storedOf = async (id: string) => (await adminModel.findById(id).lean())!;
    const sessionOf = (token: string) => sessionModel.findById(token.split('.')[0]).lean();
    const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');
    const DAY_MS = 24 * 60 * 60 * 1000;

    it('moves a legacy bcrypt hash to argon2id at sign-in, and signs in with it after', async () => {
      const id = await seed('legacy@tenant-a.example', await bcrypt.hash(PASSWORD, 10));

      await signIn('legacy@tenant-a.example').expect(201);

      const { passwordHash } = await storedOf(id);
      expect(passwordHash).toMatch(/^\$argon2id\$/);
      expect(await argon2.verify(passwordHash!, PASSWORD)).toBe(true);
      await signIn('legacy@tenant-a.example').expect(201);
      await signIn('legacy@tenant-a.example', 'WrongPass1!xx').expect(401);
    });

    // The sign-in schema applied the password policy, so an account whose password predates the
    // policy answered 400 and could not sign in at all.
    it('signs in with a password set before the policy, and answers 401 (not 400) to a wrong one', async () => {
      await seed('old@tenant-a.example', await argon2.hash('short', { type: argon2.argon2id }));

      await signIn('old@tenant-a.example', 'short').expect(201);
      await signIn('old@tenant-a.example', 'nope').expect(401);
    });

    it('refuses a deactivated admin both a sign-in and a refresh of an earlier session', async () => {
      const id = await seed('gone@tenant-a.example');
      const session = await signIn('gone@tenant-a.example').expect(201);
      // Deactivated in the database, the refresh token still stored.
      await adminModel.updateOne({ _id: id }, { $set: { isActive: false } });

      await signIn('gone@tenant-a.example').expect(401);
      await refresh(session.body.refresh_token).expect(401);
    });

    it('refuses an expired refresh token and forgets it', async () => {
      await seed('late@tenant-a.example');
      const session = await signIn('late@tenant-a.example').expect(201);
      const sessionId = session.body.refresh_token.split('.')[0];
      await sessionModel.updateOne(
        { _id: sessionId },
        { $set: { expiresAt: new Date(Date.now() - 1000) } },
      );

      const res = await refresh(session.body.refresh_token).expect(401);

      expect(res.body.message).toBe('Refresh token expired');
      expect(await sessionModel.findById(sessionId)).toBeNull();
    });

    it('a refresh token names its session, and only its SHA-256 is stored', async () => {
      const id = await seed('format@tenant-a.example');

      const token = (await signIn('format@tenant-a.example').expect(201)).body.refresh_token;

      expect(token).toMatch(/^[0-9a-f]{24}\.[A-Za-z0-9_-]{64}$/);
      const session = await sessionOf(token);
      expect(session).toMatchObject({
        adminUserId: id,
        tenantId: TENANT_A,
        tokenVersion: 0,
        tokenHash: sha256(token),
      });
      const ahead = session!.expiresAt.getTime() - Date.now();
      expect(ahead).toBeGreaterThan(7 * DAY_MS - 60_000);
      expect(ahead).toBeLessThanOrEqual(7 * DAY_MS);
      expect(JSON.stringify(session)).not.toContain(token.split('.')[1]);
      expect((await storedOf(id)).refreshTokenHash).toBeUndefined();
    });

    // The token in the httpOnly cookie, as the console refreshes: Express 5 leaves req.body
    // undefined, and the body DTO (refresh_token optional) answered 400 without main.ts's middleware
    it('refreshes from the cookie alone, with no body', async () => {
      await seed('cookie@tenant-a.example');
      const first = (await signIn('cookie@tenant-a.example').expect(201)).body.refresh_token;

      const res = await http()
        .post('/api/v1/auth/refresh')
        .set('Cookie', `refresh_token=${first}`)
        .expect(201);

      expect(res.body.access_token).toEqual(expect.any(String));
      expect(res.body.refresh_token).not.toBe(first);
      await refresh(first).expect(401);
    });

    it('rotates the refresh token: the used one stops working, the new one works once', async () => {
      await seed('rotate@tenant-a.example');
      const first = (await signIn('rotate@tenant-a.example').expect(201)).body.refresh_token;

      const second = (await refresh(first).expect(201)).body.refresh_token;

      expect(second).not.toBe(first);
      await refresh(first).expect(401);
      await refresh(second).expect(201);
      await refresh(second).expect(401);
    });

    // A refresh token is single-use: of two refreshes that present it at once (a stolen copy
    // racing its owner), one gets a new session and the other 401.
    it('lets only one of two simultaneous refreshes with one token through', async () => {
      await seed('race@tenant-a.example');
      const token = (await signIn('race@tenant-a.example').expect(201)).body.refresh_token;

      const results = await Promise.all([refresh(token), refresh(token), refresh(token)]);

      expect(results.map((r) => r.status).sort()).toEqual([201, 401, 401]);
      const winner = results.find((r) => r.status === 201)!;
      await refresh(winner.body.refresh_token).expect(201);
    });

    // A session per sign-in: a sign-in on another browser or device leaves the first one alone.
    it('a second sign-in leaves the first browser signed in: each refreshes on its own', async () => {
      await seed('twice@tenant-a.example');
      const first = (await signIn('twice@tenant-a.example').expect(201)).body.refresh_token;
      const second = (await signIn('twice@tenant-a.example').expect(201)).body.refresh_token;

      const firstNext = (await refresh(first).expect(201)).body.refresh_token;
      const secondNext = (await refresh(second).expect(201)).body.refresh_token;

      await refresh(firstNext).expect(201);
      await refresh(secondNext).expect(201);
    });

    // A refresh token stolen before the sign-out must not keep the session alive for 7 days.
    it('signing out ends the refresh token in the cookie: it no longer refreshes', async () => {
      await seed('leaving@tenant-a.example');
      const token = (await signIn('leaving@tenant-a.example').expect(201)).body.refresh_token;

      const res = await http()
        .post('/api/v1/auth/logout')
        .set('Cookie', `refresh_token=${token}`)
        .expect(201);

      expect(res.body).toEqual({ success: true });
      expect(String(res.headers['set-cookie'])).toMatch(/refresh_token=;/);
      expect(await sessionOf(token)).toBeNull();
      await refresh(token).expect(401);
    });

    it('signing out on one device leaves the other signed in', async () => {
      await seed('devices@tenant-a.example');
      const laptop = (await signIn('devices@tenant-a.example').expect(201)).body.refresh_token;
      const phone = (await signIn('devices@tenant-a.example').expect(201)).body.refresh_token;

      await http().post('/api/v1/auth/logout').set('Cookie', `refresh_token=${laptop}`).expect(201);

      await refresh(laptop).expect(401);
      await refresh(phone).expect(201);
    });

    it('signing out with the refresh token in the body (an API client) ends it too', async () => {
      await seed('api@tenant-a.example');
      const token = (await signIn('api@tenant-a.example').expect(201)).body.refresh_token;

      await http().post('/api/v1/auth/logout').send({ refresh_token: token }).expect(201);

      await refresh(token).expect(401);
    });

    it("signing out with another session's old token leaves the current session alone", async () => {
      await seed('two@tenant-a.example');
      const old = (await signIn('two@tenant-a.example').expect(201)).body.refresh_token;
      const current = (await refresh(old).expect(201)).body.refresh_token;

      await http().post('/api/v1/auth/logout').set('Cookie', `refresh_token=${old}`).expect(201);
      // Without a token at all, signing out only clears the cookies.
      await http().post('/api/v1/auth/logout').expect(201);

      await refresh(current).expect(201);
    });

    describe('a replayed or forged refresh token', () => {
      /** Moves every retired hash of the token's session a minute into the past. */
      const ageRetired = async (token: string) => {
        const session = await sessionOf(token);
        const retiredTokens = session!.retiredTokens.map(({ hash, retiredAt }) => ({
          hash,
          retiredAt: new Date(retiredAt.getTime() - 60_000),
        }));
        await sessionModel.updateOne({ _id: session!._id }, { $set: { retiredTokens } });
      };
      const reuses = () =>
        events.emit.mock.calls.filter(
          ([type]) => type === DomainEventType.ADMIN_USER_REFRESH_TOKEN_REUSED,
        );

      it('a replayed token ends its own session and no other', async () => {
        const id = await seed('replay@tenant-a.example');
        const a1 = (await signIn('replay@tenant-a.example').expect(201)).body.refresh_token;
        const b1 = (await signIn('replay@tenant-a.example').expect(201)).body.refresh_token;
        const a2 = (await refresh(a1).expect(201)).body.refresh_token;
        await ageRetired(a2);
        events.emit.mockClear();

        const res = await refresh(a1).expect(401);

        expect(res.body.message).toBe('Invalid refresh token');
        await refresh(a2).expect(401);
        expect(reuses()).toHaveLength(1);
        const [, aggregateId, payload, options] = reuses()[0];
        expect(aggregateId).toBe(id);
        expect(payload).toEqual({ adminUserId: id });
        expect(options).toEqual(
          expect.objectContaining({ actor: 'anonymous', tenantId: TENANT_A }),
        );
        expect(
          getEventSchema(DomainEventType.ADMIN_USER_REFRESH_TOKEN_REUSED).safeParse(payload)
            .success,
        ).toBe(true);
        await refresh(b1).expect(201);
        expect((await storedOf(id)).tokenVersion).toBe(0);
      });

      it('a token retired three rotations ago is recognised as well', async () => {
        await seed('thrice@tenant-a.example');
        const t1 = (await signIn('thrice@tenant-a.example').expect(201)).body.refresh_token;
        const t2 = (await refresh(t1).expect(201)).body.refresh_token;
        const t3 = (await refresh(t2).expect(201)).body.refresh_token;
        const t4 = (await refresh(t3).expect(201)).body.refresh_token;
        await ageRetired(t4);

        await refresh(t1).expect(401);

        expect(reuses()).toHaveLength(1);
        expect(await sessionOf(t4)).toBeNull();
        await refresh(t4).expect(401);
      });

      // A session id is guessable and the route is public: a token that names a session but
      // matches none of its hashes must not let anyone sign an admin out.
      it('a forged token for a live session id revokes nothing: the session stays usable and nothing is audited', async () => {
        const id = await seed('forged@tenant-a.example');
        const token = (await signIn('forged@tenant-a.example').expect(201)).body.refresh_token;
        const forged = `${token.split('.')[0]}.${'A'.repeat(64)}`;
        events.emit.mockClear();

        const res = await refresh(forged).expect(401);
        await http()
          .post('/api/v1/auth/logout')
          .set('Cookie', `refresh_token=${forged}`)
          .expect(201);

        expect(res.body.message).toBe('Invalid refresh token');
        await refresh(token).expect(201);
        expect((await storedOf(id)).tokenVersion).toBe(0);
        expect(reuses()).toHaveLength(0);
      });

      it('a token that names no session answers 401 and ends nothing', async () => {
        await seed('nobody@tenant-a.example');
        const token = (await signIn('nobody@tenant-a.example').expect(201)).body.refresh_token;
        const unknown = `${new Types.ObjectId().toHexString()}.${'B'.repeat(64)}`;

        const res = await refresh(unknown).expect(401);

        expect(res.body.message).toBe('Invalid refresh token');
        await refresh(token).expect(201);
        expect(reuses()).toHaveLength(0);
      });
    });

    describe('a refresh token from before the upgrade (the single slot)', () => {
      /** A token of the single slot: 64 base64url characters, stored on the admin as its hash. */
      const seedSlot = async (id: string, expiresInMs = DAY_MS) => {
        const token = randomBytes(48).toString('base64url');
        await adminModel.updateOne(
          { _id: id },
          {
            $set: {
              refreshTokenHash: sha256(token),
              refreshTokenExpiresAt: new Date(Date.now() + expiresInMs),
            },
          },
        );
        return token;
      };

      it('a refresh token from before the upgrade keeps working and becomes a session', async () => {
        const id = await seed('upgrade@tenant-a.example');
        const lastLoginAt = new Date('2026-11-20T08:00:00.000Z');
        await adminModel.updateOne({ _id: id }, { $set: { lastLoginAt } });
        const legacy = await seedSlot(id);

        const res = await refresh(legacy).expect(201);

        expect(res.body.refresh_token).toMatch(/^[0-9a-f]{24}\.[A-Za-z0-9_-]{64}$/);
        const stored = await storedOf(id);
        expect(stored.refreshTokenHash).toBeUndefined();
        expect(stored.refreshTokenExpiresAt).toBeUndefined();
        expect(stored.lastLoginAt).toEqual(lastLoginAt);
        await refresh(legacy).expect(401);
        await refresh(res.body.refresh_token).expect(201);
      });

      it('a sign-in leaves a device that still holds a token from before the upgrade signed in', async () => {
        const id = await seed('mixed@tenant-a.example');
        const legacy = await seedSlot(id);

        const fresh = (await signIn('mixed@tenant-a.example').expect(201)).body.refresh_token;

        expect((await storedOf(id)).refreshTokenHash).toBe(sha256(legacy));
        await refresh(legacy).expect(201);
        await refresh(fresh).expect(201);
      });

      it('an expired token from before the upgrade answers 401 and is forgotten', async () => {
        const id = await seed('stale-slot@tenant-a.example');
        const legacy = await seedSlot(id, -1000);

        const res = await refresh(legacy).expect(401);

        expect(res.body.message).toBe('Refresh token expired');
        expect((await storedOf(id)).refreshTokenHash).toBeUndefined();
        expect(await sessionModel.countDocuments({ adminUserId: id })).toBe(0);
      });

      it('signing out with a token from before the upgrade clears it', async () => {
        const id = await seed('slot-out@tenant-a.example');
        const legacy = await seedSlot(id);

        await http()
          .post('/api/v1/auth/logout')
          .set('Cookie', `refresh_token=${legacy}`)
          .expect(201);

        expect((await storedOf(id)).refreshTokenHash).toBeUndefined();
        await refresh(legacy).expect(401);
      });
    });

    describe('every path that ends all sessions', () => {
      /** An operator of tenant A signed in on two devices. */
      const signedInTwice = async (email: string) => {
        const id = await seed(email);
        const tokens = [
          (await signIn(email).expect(201)).body.refresh_token as string,
          (await signIn(email).expect(201)).body.refresh_token as string,
        ];
        return { id, tokens };
      };
      const expectAllEnded = async (id: string, tokens: string[]) => {
        for (const token of tokens) await refresh(token).expect(401);
        expect(await sessionModel.countDocuments({ adminUserId: id })).toBe(0);
      };

      it("revoking an admin's sessions ends them on every device", async () => {
        const { id, tokens } = await signedInTwice('revoked@tenant-a.example');

        await http().post(`/api/v1/auth/revoke/${id}`).set(as(ownerA)).expect(201);

        await expectAllEnded(id, tokens);
      });

      it('deactivating an admin ends the sessions on every device', async () => {
        const { id, tokens } = await signedInTwice('deactivated@tenant-a.example');

        await http()
          .patch(`/api/v1/auth/users/${id}`)
          .set(as(ownerA))
          .send({ isActive: false })
          .expect(200);

        await expectAllEnded(id, tokens);
      });

      it('a password change ends the sessions on every device', async () => {
        const email = 'changed@tenant-a.example';
        const { id, tokens } = await signedInTwice(email);
        const self = { sub: id, email, roles: ['operator'], tenantId: TENANT_A };

        await http()
          .post('/api/v1/auth/change-password')
          .set(as(self))
          .send({ currentPassword: PASSWORD, newPassword: 'OtherValid2!yy' })
          .expect(201);

        await expectAllEnded(id, tokens);
      });

      // All an older build's revoke, deactivation or password change does to the new store
      it("a session from before the admin's token version moved cannot refresh", async () => {
        const id = await seed('moved@tenant-a.example');
        const token = (await signIn('moved@tenant-a.example').expect(201)).body.refresh_token;

        await adminModel.updateOne({ _id: id }, { $inc: { tokenVersion: 1 } });

        await refresh(token).expect(401);
        expect(await sessionOf(token)).toBeNull();
      });
    });
  });

  // Who signed in and out, and every path that ends an admin's sessions, is in the audit log:
  // ids only, checked against the event schema the audit log receives.
  describe('audit of sign-ins and session ends', () => {
    const http = () => request(app.getHttpServer());
    const signIn = (email: string, password = PASSWORD) =>
      http().post('/api/v1/auth/login').send({ email, password });
    const refresh = (refreshToken: string) =>
      http().post('/api/v1/auth/refresh').send({ refresh_token: refreshToken });
    const seed = async (email: string, fields: Partial<AdminUser> = {}) => {
      const doc = await adminModel.create({
        email,
        name: email,
        passwordHash: await argon2.hash(PASSWORD, { type: argon2.argon2id }),
        role: 'operator',
        tenantId: TENANT_A,
        ...fields,
      });
      return String(doc._id);
    };
    /** The emits of one event type, each payload checked against its schema. */
    const emitted = (type: DomainEventType) =>
      events.emit.mock.calls
        .filter(([t]) => t === type)
        .map(([, aggregateId, payload, options]) => {
          expect(getEventSchema(type).parse(payload)).toEqual(payload);
          return { aggregateId, payload, options };
        });

    it("a password sign-in is audited once, with the admin's id and no address", async () => {
      const id = await seed('audited@tenant-a.example');

      await signIn('audited@tenant-a.example').expect(201);

      expect(emitted(DomainEventType.ADMIN_USER_SIGNED_IN)).toEqual([
        {
          aggregateId: id,
          payload: { adminUserId: id, authSource: 'local' },
          options: { tenantId: TENANT_A, actor: 'audited@tenant-a.example' },
        },
      ]);

      // With MFA the sign-in is the challenge, not the password step.
      const mfaId = await seed('mfa-audited@tenant-a.example', { mfaEnabled: true });
      events.emit.mockClear();
      const first = await signIn('mfa-audited@tenant-a.example').expect(201);
      expect(emitted(DomainEventType.ADMIN_USER_SIGNED_IN)).toEqual([]);
      await http()
        .post('/api/v1/auth/mfa/challenge')
        .send({ mfa_token: first.body.mfa_token, code: '123456' })
        .expect(201);
      expect(emitted(DomainEventType.ADMIN_USER_SIGNED_IN).map((e) => e.payload)).toEqual([
        { adminUserId: mfaId, authSource: 'local' },
      ]);
    });

    it('a refused sign-in and a token refresh audit no sign-in', async () => {
      await seed('quiet-audit@tenant-a.example');
      await signIn('quiet-audit@tenant-a.example', 'WrongPass1!xx').expect(401);
      expect(events.emit).not.toHaveBeenCalled();

      const token = (await signIn('quiet-audit@tenant-a.example').expect(201)).body.refresh_token;
      events.emit.mockClear();
      await refresh(token).expect(201);

      expect(events.emit).not.toHaveBeenCalled();
    });

    it('a sign-out is audited when it ended a session, and not when the token was stale', async () => {
      const id = await seed('out@tenant-a.example');
      const old = (await signIn('out@tenant-a.example').expect(201)).body.refresh_token;
      const current = (await refresh(old).expect(201)).body.refresh_token;
      events.emit.mockClear();

      await http().post('/api/v1/auth/logout').send({ refresh_token: old }).expect(201);
      expect(events.emit).not.toHaveBeenCalled();

      await http().post('/api/v1/auth/logout').send({ refresh_token: current }).expect(201);
      expect(emitted(DomainEventType.ADMIN_USER_SIGNED_OUT)).toEqual([
        {
          aggregateId: id,
          payload: { adminUserId: id },
          options: { tenantId: TENANT_A, actor: 'out@tenant-a.example' },
        },
      ]);
    });

    it("revoking an admin's sessions is audited with who did it", async () => {
      const id = await seed('revoke-audit@tenant-a.example');

      await http().post(`/api/v1/auth/revoke/${id}`).set(as(ownerA)).expect(201);

      expect(emitted(DomainEventType.ADMIN_USER_SESSIONS_REVOKED)).toEqual([
        {
          aggregateId: id,
          payload: { adminUserId: id, revokedBy: ownerA.sub },
          options: { tenantId: TENANT_A },
        },
      ]);
      events.emit.mockClear();
      await expect(
        moduleRef
          .get(AuthLocalService)
          .revokeAllSessions(new Types.ObjectId().toString(), TENANT_A, ownerA.sub),
      ).resolves.toBe(false);
      expect(events.emit).not.toHaveBeenCalled();
    });

    it('a password change is audited', async () => {
      const id = await seed('pw-audit@tenant-a.example');
      const self = {
        sub: id,
        email: 'pw-audit@tenant-a.example',
        roles: ['operator'],
        tenantId: TENANT_A,
      };

      await http()
        .post('/api/v1/auth/change-password')
        .set(as(self))
        .send({ currentPassword: PASSWORD, newPassword: 'OtherValid2!yy' })
        .expect(201);

      expect(emitted(DomainEventType.ADMIN_USER_PASSWORD_CHANGED)).toEqual([
        { aggregateId: id, payload: { adminUserId: id }, options: { tenantId: TENANT_A } },
      ]);
    });

    it('deactivating and reactivating an admin are audited with who did it', async () => {
      const setActive = (caller: Caller, id: string, isActive: boolean) =>
        http().patch(`/api/v1/auth/users/${id}`).set(as(caller)).send({ isActive });

      await setActive(ownerA, operatorA.sub, false).expect(200);
      await setActive(ownerA, operatorA.sub, true).expect(200);

      expect(emitted(DomainEventType.ADMIN_USER_ACTIVE_CHANGED).map((e) => e.payload)).toEqual([
        { adminUserId: operatorA.sub, isActive: false, changedBy: ownerA.sub },
        { adminUserId: operatorA.sub, isActive: true, changedBy: ownerA.sub },
      ]);

      // The tenant's last active super-admin: refused, nothing audited.
      events.emit.mockClear();
      await adminModel.updateMany(
        { tenantId: TENANT_A, role: 'super-admin', _id: { $ne: ownerA.sub } },
        { $set: { isActive: false } },
      );
      const oidcOwner = { ...ownerA, sub: 'oidc-owner' };
      await setActive(oidcOwner, ownerA.sub, false).expect(409);
      expect(events.emit).not.toHaveBeenCalled();
    });
  });
});
