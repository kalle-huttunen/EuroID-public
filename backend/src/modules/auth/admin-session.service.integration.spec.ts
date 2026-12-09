/**
 * The refresh session store on in-memory MongoDB: one session per sign-in, a token that rotates
 * at every refresh, the retired hashes that recognise a replayed token, the cap per admin, expiry
 * and the ends. Times are moved through the model, never by waiting.
 */
import { HttpException, HttpStatus, UnauthorizedException } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { MongooseModule, getModelToken } from '@nestjs/mongoose';
import { Test, TestingModule } from '@nestjs/testing';
import { Model, Types } from 'mongoose';
import { DomainEventEmitterService } from '@infrastructure/events/event-emitter.service';
import { DomainEventType } from '@infrastructure/events/event-types';
import { getEventSchema } from '@infrastructure/events/event-payload-schemas';
import { closeTestDb, createMockEventEmitter, testDbUri } from '@testing';
import { AdminAuthEventsService } from './admin-auth-events.service';
import { hashRefreshToken, sessionIdOf } from './admin-session-token';
import {
  AdminSessionService,
  LiveSession,
  MAX_RETIRED_TOKENS,
  REFRESH_TOKEN_REUSE_GRACE_MS,
  RETIRED_TOKEN_RETENTION_MS,
} from './admin-session.service';
import {
  AdminSession,
  AdminSessionDocument,
  AdminSessionSchema,
} from './schemas/admin-session.schema';
import type { AdminUserDocument } from './schemas/admin-user.schema';

const DAY_MS = 24 * 60 * 60 * 1000;

type AdminStub = Pick<AdminUserDocument, '_id' | 'tenantId' | 'tokenVersion'>;

const adminOf = (tenantId = 'tenant-a', tokenVersion = 3): AdminStub =>
  ({ _id: new Types.ObjectId(), tenantId, tokenVersion }) as unknown as AdminStub;

/** The HTTP status a call is refused with, or 'resolved'. */
async function statusOf(call: Promise<unknown>): Promise<number | 'resolved'> {
  try {
    await call;
    return 'resolved';
  } catch (error) {
    if (error instanceof HttpException) return error.getStatus();
    throw error;
  }
}

describe('AdminSessionService (in-memory MongoDB)', () => {
  let moduleRef: TestingModule;
  let service: AdminSessionService;
  let sessionModel: Model<AdminSessionDocument>;
  let events: ReturnType<typeof createMockEventEmitter>;

  beforeAll(async () => {
    events = createMockEventEmitter();
    moduleRef = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true, load: [() => ({})] }),
        MongooseModule.forRoot(testDbUri()),
        MongooseModule.forFeature([{ name: AdminSession.name, schema: AdminSessionSchema }]),
      ],
      providers: [
        AdminSessionService,
        AdminAuthEventsService,
        { provide: DomainEventEmitterService, useValue: events },
      ],
    }).compile();
    service = moduleRef.get(AdminSessionService);
    sessionModel = moduleRef.get(getModelToken(AdminSession.name));
    await sessionModel.init();
  });

  afterEach(async () => {
    await sessionModel.deleteMany({});
    events.emit.mockClear();
  });

  afterAll(async () => {
    await moduleRef.close();
    await closeTestDb();
  });

  const stored = (token: string) => sessionModel.findById(sessionIdOf(token)).lean();

  /** Moves every retired hash of the session `ms` into the past. */
  const ageRetired = async (token: string, ms: number) => {
    const session = await stored(token);
    const retiredTokens = session!.retiredTokens.map(({ hash, retiredAt }) => ({
      hash,
      retiredAt: new Date(retiredAt.getTime() - ms),
    }));
    await sessionModel.updateOne({ _id: sessionIdOf(token) }, { $set: { retiredTokens } });
  };

  const live = async (token: string): Promise<LiveSession> => {
    const verified = await service.verify(token);
    if (!('live' in verified)) throw new Error('expected a live session');
    return verified.live;
  };

  /** One refresh: the presented token is verified and rotated; the new token. */
  const refresh = async (token: string) => service.rotate(await live(token));

  it('stores exactly the fields of a session: no address, no device, no token', async () => {
    expect(Object.keys(AdminSessionSchema.paths).sort()).toEqual([
      '__v',
      '_id',
      'adminUserId',
      'createdAt',
      'expiresAt',
      'lastUsedAt',
      'retiredTokens',
      'tenantId',
      'tokenHash',
      'tokenVersion',
    ]);
    const retired = AdminSessionSchema.path('retiredTokens') as unknown as {
      schema: { paths: Record<string, unknown> };
    };
    expect(Object.keys(retired.schema.paths).sort()).toEqual(['hash', 'retiredAt']);

    const admin = adminOf();
    const token = await service.start(admin);
    const second = await refresh(token);
    const json = JSON.stringify(await stored(second));

    expect(json).not.toContain(token);
    expect(json).not.toContain(second);
    expect(json).not.toContain(token.split('.')[1]);
    expect(json).not.toContain(second.split('.')[1]);
    expect(await stored(second)).toMatchObject({
      adminUserId: String(admin._id),
      tenantId: 'tenant-a',
      tokenVersion: 3,
      tokenHash: hashRefreshToken(second),
    });
  });

  it('rotates while the presented token is the stored one, and keeps the hash of the token it retired', async () => {
    const first = await service.start(adminOf());

    const second = await refresh(first);

    expect(sessionIdOf(second)).toBe(sessionIdOf(first));
    expect(second).not.toBe(first);
    const session = await stored(second);
    expect(session!.tokenHash).toBe(hashRefreshToken(second));
    expect(session!.retiredTokens.map((r) => r.hash)).toEqual([hashRefreshToken(first)]);
    expect(await refresh(second)).toMatch(/^[0-9a-f]{24}\./);
  });

  it('of two rotations with one token only one wins', async () => {
    const first = await service.start(adminOf());
    const [a, b] = await Promise.all([live(first), live(first)]);

    const outcomes = await Promise.allSettled([service.rotate(a), service.rotate(b)]);

    const won = outcomes.filter((o) => o.status === 'fulfilled');
    const lost = outcomes.filter((o) => o.status === 'rejected') as PromiseRejectedResult[];
    expect(won).toHaveLength(1);
    expect(lost).toHaveLength(1);
    expect(lost[0].reason).toBeInstanceOf(UnauthorizedException);
    expect((await stored(first))!.retiredTokens).toHaveLength(1);
  });

  it('a token retired within the grace is refused and changes nothing', async () => {
    const first = await service.start(adminOf());
    const second = await refresh(first);
    const before = await stored(second);

    await expect(service.verify(first)).rejects.toThrow(
      new UnauthorizedException('Invalid refresh token'),
    );

    expect(await stored(second)).toEqual(before);
    expect(REFRESH_TOKEN_REUSE_GRACE_MS).toBe(10_000);
  });

  it('a token retired longer ago than the grace is a replay, also two and three rotations later', async () => {
    const admin = adminOf();
    const t1 = await service.start(admin);
    const t2 = await refresh(t1);
    const t3 = await refresh(t2);
    await ageRetired(t3, 60_000);
    const ref = {
      sessionId: sessionIdOf(t1),
      adminUserId: String(admin._id),
      tenantId: 'tenant-a',
    };

    expect(await service.verify(t1)).toEqual({ replayed: ref });

    const t4 = await refresh(t3);
    await ageRetired(t4, 60_000);
    expect(await service.verify(t1)).toEqual({ replayed: ref });
    expect(await service.verify(t2)).toEqual({ replayed: ref });
    expect(await service.verify(t3)).toEqual({ replayed: ref });
    // verify only reports: the session is still there and its current token still refreshes
    expect(await refresh(t4)).toMatch(/^[0-9a-f]{24}\./);
  });

  it('a forged token for a live session id is refused like an unknown one: nothing is written and the session still rotates', async () => {
    const token = await service.start(adminOf());
    const forged = `${sessionIdOf(token)}.${'A'.repeat(64)}`;
    const before = await stored(token);

    await expect(service.verify(forged)).rejects.toThrow(
      new UnauthorizedException('Invalid refresh token'),
    );
    expect(await service.endByToken(forged)).toBeNull();

    expect(await stored(token)).toEqual(before);
    expect(events.emit).not.toHaveBeenCalled();
    expect(await refresh(token)).toMatch(/^[0-9a-f]{24}\./);
  });

  it('forgets a retired hash after 7 days and keeps every younger one', async () => {
    const token = await service.start(adminOf());
    const now = Date.now();
    const old = {
      hash: 'a'.repeat(64),
      retiredAt: new Date(now - RETIRED_TOKEN_RETENTION_MS - 60_000),
    };
    const young = [
      { hash: 'b'.repeat(64), retiredAt: new Date(now - RETIRED_TOKEN_RETENTION_MS + 60_000) },
      { hash: 'c'.repeat(64), retiredAt: new Date(now - 60_000) },
    ];
    await sessionModel.updateOne(
      { _id: sessionIdOf(token) },
      { $set: { retiredTokens: [old, ...young] } },
    );

    const next = await refresh(token);

    expect((await stored(next))!.retiredTokens.map((r) => r.hash)).toEqual([
      'b'.repeat(64),
      'c'.repeat(64),
      hashRefreshToken(token),
    ]);
    expect(RETIRED_TOKEN_RETENTION_MS).toBe(7 * DAY_MS);
  });

  it('refuses to rotate a session that holds 5000 retired hashes younger than 7 days, and drops none', async () => {
    const token = await service.start(adminOf());
    const retiredAt = new Date(Date.now() - DAY_MS);
    const retiredTokens = Array.from({ length: MAX_RETIRED_TOKENS }, (_, i) => ({
      hash: i.toString(16).padStart(64, '0'),
      retiredAt,
    }));
    await sessionModel.updateOne({ _id: sessionIdOf(token) }, { $set: { retiredTokens } });
    const before = await stored(token);

    expect(await statusOf(refresh(token))).toBe(HttpStatus.TOO_MANY_REQUESTS);

    expect(await stored(token)).toEqual(before);
    expect(MAX_RETIRED_TOKENS).toBe(5000);
  });

  it('refuses an expired session and deletes it', async () => {
    const token = await service.start(adminOf());
    await sessionModel.updateOne(
      { _id: sessionIdOf(token) },
      { $set: { expiresAt: new Date(Date.now() - 1000) } },
    );

    await expect(service.verify(token)).rejects.toThrow(
      new UnauthorizedException('Refresh token expired'),
    );

    expect(await stored(token)).toBeNull();
  });

  it('the sixth session evicts the least recently used one and reports it', async () => {
    const admin = adminOf();
    const tokens: string[] = [];
    for (let i = 0; i < 5; i++) tokens.push(await service.start(admin));
    // The third sign-in is the one used longest ago.
    const ages = [5, 4, 9, 3, 2];
    for (const [i, token] of tokens.entries()) {
      await sessionModel.updateOne(
        { _id: sessionIdOf(token) },
        { $set: { lastUsedAt: new Date(Date.now() - ages[i] * 60_000) } },
      );
    }
    events.emit.mockClear();

    const sixth = await service.start(admin);

    expect(await stored(tokens[2])).toBeNull();
    for (const token of [tokens[0], tokens[1], tokens[3], tokens[4], sixth]) {
      expect(await stored(token)).not.toBeNull();
    }
    const adminUserId = String(admin._id);
    expect(events.emit).toHaveBeenCalledTimes(1);
    expect(events.emit).toHaveBeenCalledWith(
      DomainEventType.ADMIN_USER_SESSION_EVICTED,
      adminUserId,
      { adminUserId },
      expect.objectContaining({ tenantId: 'tenant-a' }),
    );
    expect(
      getEventSchema(DomainEventType.ADMIN_USER_SESSION_EVICTED).parse({ adminUserId }),
    ).toEqual({ adminUserId });
  });

  it('expired sessions and sessions of an older token version do not count toward the cap', async () => {
    const admin = adminOf();
    const tokens: string[] = [];
    for (let i = 0; i < 5; i++) tokens.push(await service.start(admin));
    await sessionModel.updateOne(
      { _id: sessionIdOf(tokens[0]) },
      { $set: { expiresAt: new Date(Date.now() - 1000) } },
    );
    await sessionModel.updateOne({ _id: sessionIdOf(tokens[1]) }, { $set: { tokenVersion: 2 } });
    events.emit.mockClear();

    const sixth = await service.start(admin);

    expect(events.emit).not.toHaveBeenCalled();
    expect(await stored(tokens[0])).toBeNull();
    expect(await stored(tokens[1])).toBeNull();
    for (const token of [tokens[2], tokens[3], tokens[4], sixth]) {
      expect(await stored(token)).not.toBeNull();
    }
  });

  it('ends a session only for its current token', async () => {
    const admin = adminOf();
    const first = await service.start(admin);
    const second = await refresh(first);

    expect(await service.endByToken(first)).toBeNull();
    expect(await stored(second)).not.toBeNull();

    expect(await service.endByToken(second)).toEqual({
      sessionId: sessionIdOf(second),
      adminUserId: String(admin._id),
      tenantId: 'tenant-a',
    });
    expect(await stored(second)).toBeNull();
  });

  it("ends every session of one admin and no other admin's", async () => {
    const alice = adminOf();
    const bob = adminOf();
    const aliceTokens = [await service.start(alice), await service.start(alice)];
    const bobToken = await service.start(bob);

    await service.endAllOf(String(alice._id));

    for (const token of aliceTokens) expect(await stored(token)).toBeNull();
    expect(await stored(bobToken)).not.toBeNull();
  });
});
