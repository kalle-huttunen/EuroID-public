import {
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { refreshTokenLifetimeMs } from '@infrastructure/auth/auth-cookies';
import { AdminAuthEventsService } from './admin-auth-events.service';
import { hashRefreshToken, newSessionToken, sameHash, sessionIdOf } from './admin-session-token';
import { AdminSession, AdminSessionDocument } from './schemas/admin-session.schema';
import type { AdminUserDocument } from './schemas/admin-user.schema';

/**
 * A retired token that comes back within this long is the loser of two refreshes that started
 * with one token (or a request the console gave up on): refused, and nothing else happens. Twice
 * the console's refresh timeout (frontend/src/api/data.ts).
 */
export const REFRESH_TOKEN_REUSE_GRACE_MS = 10_000;

/**
 * How long a retired token's hash is kept: as long as a browser can hold a copy, which is the
 * refresh cookie's default lifetime. Kept by time, not by count, so a thief cannot push a stolen
 * token's hash out of the list by refreshing quickly.
 */
export const RETIRED_TOKEN_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * At most this many retired hashes younger than the retention per session: a rotation beyond it
 * is refused (429), so no young hash is ever dropped. The console rotates at most about 700
 * times in 7 days (once per 15-minute access cookie).
 */
export const MAX_RETIRED_TOKENS = 5000;

const DEFAULT_MAX_SESSIONS_PER_ADMIN = 5;
const INVALID = 'Invalid refresh token';

/** A session by its id, and whose it is. */
export interface SessionRef {
  sessionId: string;
  adminUserId: string;
  tenantId: string;
}

/** A session whose current token was presented. */
export interface LiveSession extends SessionRef {
  tokenVersion: number;
  tokenHash: string;
  retiredTokens: { hash: string; retiredAt: Date }[];
}

/** `replayed`: a token this session retired longer ago than the grace came back. */
export type Verified = { live: LiveSession } | { replayed: SessionRef };

type StoredSession = AdminSession & { _id: Types.ObjectId };

/**
 * The refresh sessions of console admins (collection admin_sessions): one per completed sign-in,
 * so every browser or device refreshes on its own. A session holds the SHA-256 of its current
 * refresh token and of the tokens it retired, never a token. The authority over "every session
 * ends" is the admin's tokenVersion (AuthLocalService): a session whose recorded version differs
 * cannot refresh, and deleting the documents here is cleanup.
 */
@Injectable()
export class AdminSessionService {
  private readonly logger = new Logger(AdminSessionService.name);

  constructor(
    @InjectModel(AdminSession.name) private readonly sessions: Model<AdminSessionDocument>,
    private readonly config: ConfigService,
    private readonly authEvents: AdminAuthEventsService,
  ) {}

  /** A new session for a completed sign-in; its refresh token. May evict another session. */
  async start(
    admin: Pick<AdminUserDocument, '_id' | 'tenantId' | 'tokenVersion'>,
  ): Promise<string> {
    const _id = new Types.ObjectId();
    const { token, hash } = newSessionToken(_id.toHexString());
    const adminUserId = String(admin._id);
    const tokenVersion = admin.tokenVersion ?? 0;
    const now = new Date();
    await this.sessions.create({
      _id,
      adminUserId,
      tenantId: admin.tenantId,
      tokenHash: hash,
      retiredTokens: [],
      tokenVersion,
      lastUsedAt: now,
      expiresAt: this.expiryFrom(now),
    });
    await this.makeRoom(adminUserId, admin.tenantId, tokenVersion);
    return token;
  }

  /**
   * The session a refresh token names, if the token is its current one, or a replay of one it
   * retired. Anything else answers 401 and writes nothing: a session id can be guessed, so a
   * token that merely names a session must not change it. An expired session is deleted.
   */
  async verify(refreshToken: string): Promise<Verified> {
    const sessionId = sessionIdOf(refreshToken);
    if (!sessionId) throw new UnauthorizedException(INVALID);
    const session = await this.sessions.findById(sessionId).lean<StoredSession>();
    if (!session) throw new UnauthorizedException(INVALID);

    const hash = hashRefreshToken(refreshToken);
    const current = sameHash(hash, session.tokenHash);
    const retired = current
      ? undefined
      : session.retiredTokens.find((entry) => sameHash(hash, entry.hash));
    if (!current && !retired) throw new UnauthorizedException(INVALID);

    if (session.expiresAt.getTime() <= Date.now()) {
      await this.sessions.deleteOne({ _id: session._id });
      throw new UnauthorizedException('Refresh token expired');
    }
    const ref: SessionRef = {
      sessionId,
      adminUserId: session.adminUserId,
      tenantId: session.tenantId,
    };
    if (retired) {
      if (Date.now() - retired.retiredAt.getTime() <= REFRESH_TOKEN_REUSE_GRACE_MS) {
        throw new UnauthorizedException(INVALID);
      }
      return { replayed: ref };
    }
    return {
      live: {
        ...ref,
        tokenVersion: session.tokenVersion,
        tokenHash: session.tokenHash,
        retiredTokens: session.retiredTokens,
      },
    };
  }

  /**
   * The session's next refresh token. Only while the token `verify` saw is still the stored one:
   * of two refreshes with one token only one rotates, the other answers 401. Retired hashes
   * older than the retention are dropped; at MAX_RETIRED_TOKENS younger ones the answer is 429.
   */
  async rotate(session: LiveSession): Promise<string> {
    const now = new Date();
    const keptAfter = now.getTime() - RETIRED_TOKEN_RETENTION_MS;
    const kept = session.retiredTokens
      .filter((entry) => entry.retiredAt.getTime() > keptAfter)
      .map(({ hash, retiredAt }) => ({ hash, retiredAt }));
    if (kept.length >= MAX_RETIRED_TOKENS) {
      throw new HttpException(
        'Too many refreshes for this session. Sign in again.',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    const { token, hash } = newSessionToken(session.sessionId);
    const rotated = await this.sessions.updateOne(
      { _id: session.sessionId, tokenHash: session.tokenHash },
      {
        $set: {
          tokenHash: hash,
          lastUsedAt: now,
          expiresAt: this.expiryFrom(now),
          retiredTokens: [...kept, { hash: session.tokenHash, retiredAt: now }],
        },
      },
    );
    if (rotated.matchedCount === 0) throw new UnauthorizedException(INVALID);
    return token;
  }

  /** Sign-out: ends the session whose current token this is; any other token ends nothing. */
  async endByToken(refreshToken: string): Promise<SessionRef | null> {
    const sessionId = sessionIdOf(refreshToken);
    if (!sessionId) return null;
    const ended = await this.sessions
      .findOneAndDelete(
        { _id: sessionId, tokenHash: hashRefreshToken(refreshToken) },
        { projection: { adminUserId: 1, tenantId: 1 } },
      )
      .lean<StoredSession>();
    if (!ended) return null;
    return { sessionId, adminUserId: ended.adminUserId, tenantId: ended.tenantId };
  }

  /** Ends one session (a replay, an inactive admin, a stale token version). */
  async end(sessionId: string): Promise<void> {
    await this.sessions.deleteOne({ _id: sessionId });
  }

  /**
   * Deletes every session of the admin. Cleanup only: the caller has already moved the admin's
   * tokenVersion, which stops the sessions refreshing, so a failure is logged and swallowed.
   */
  async endAllOf(adminUserId: string): Promise<void> {
    try {
      await this.sessions.deleteMany({ adminUserId });
    } catch (error: unknown) {
      this.logger.error(
        `Ending the sessions of admin ${adminUserId} failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  /**
   * The admin's dead sessions (expired, or of an older tokenVersion) are deleted, then the live
   * ones beyond AUTH_MAX_SESSIONS_PER_ADMIN, least recently used first, each reported.
   */
  private async makeRoom(adminUserId: string, tenantId: string, tokenVersion: number) {
    const now = new Date();
    await this.sessions.deleteMany({
      adminUserId,
      $or: [{ expiresAt: { $lte: now } }, { tokenVersion: { $ne: tokenVersion } }],
    });
    const cap =
      this.config.get<number>('auth.AUTH_MAX_SESSIONS_PER_ADMIN') ?? DEFAULT_MAX_SESSIONS_PER_ADMIN;
    const surplus = await this.sessions
      .find({ adminUserId }, { _id: 1, lastUsedAt: 1, expiresAt: 1, tokenVersion: 1 })
      .sort({ lastUsedAt: -1, _id: -1 })
      .skip(cap)
      .lean<StoredSession[]>();
    for (const session of surplus) {
      const evicted = await this.sessions.deleteOne({ _id: session._id });
      if (evicted.deletedCount === 1) this.authEvents.sessionEvicted(adminUserId, tenantId);
    }
  }

  private expiryFrom(lastUsedAt: Date): Date {
    const lifetime = refreshTokenLifetimeMs(this.config.get<string>('REFRESH_TOKEN_EXPIRY_DAYS'));
    return new Date(lastUsedAt.getTime() + lifetime);
  }
}
