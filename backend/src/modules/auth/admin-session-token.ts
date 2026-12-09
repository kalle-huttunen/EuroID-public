/**
 * The refresh token of a console session: `<sessionId>.<secret>`, the session's 24 hex characters,
 * a dot and 48 random bytes in base64url. The id lets the server read one session and compare the
 * token with the hashes that session stored; the secret is what proves the token. A token of the
 * single slot of earlier builds is 64 base64url characters without a dot, so it names no session.
 */
import { createHash, randomBytes, timingSafeEqual } from 'crypto';

const SESSION_TOKEN = /^([0-9a-f]{24})\.[A-Za-z0-9_-]{64}$/;

/** SHA-256 hex of the whole token: all the server stores of it. */
export function hashRefreshToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

/** A new token for the session `sessionId`, and the hash to store. */
export function newSessionToken(sessionId: string): { token: string; hash: string } {
  const token = `${sessionId}.${randomBytes(48).toString('base64url')}`;
  return { token, hash: hashRefreshToken(token) };
}

/** The session a token names, or null for any other string (a single-slot token included). */
export function sessionIdOf(token: unknown): string | null {
  if (typeof token !== 'string') return null;
  return SESSION_TOKEN.exec(token)?.[1] ?? null;
}

/** Whether two stored hashes are equal, compared in constant time. */
export function sameHash(a: string, b: string): boolean {
  const left = Buffer.from(a, 'utf8');
  const right = Buffer.from(b, 'utf8');
  return left.length === right.length && timingSafeEqual(left, right);
}
