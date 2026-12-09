import { createHash, randomBytes } from 'crypto';
import { Types } from 'mongoose';
import { hashRefreshToken, newSessionToken, sessionIdOf } from './admin-session-token';

/**
 * A refresh token names its session, so the server reads one session and compares the token with
 * that session's hashes. A token of the single slot of earlier builds must never be read as one.
 */
describe('admin session token', () => {
  it('a session token is its session id, a dot and 64 base64url characters', () => {
    const sessionId = new Types.ObjectId().toHexString();

    const { token } = newSessionToken(sessionId);

    expect(token).toMatch(/^[0-9a-f]{24}\.[A-Za-z0-9_-]{64}$/);
    expect(token.startsWith(`${sessionId}.`)).toBe(true);
    expect(sessionIdOf(token)).toBe(sessionId);
    expect(newSessionToken(sessionId).token).not.toBe(token);
  });

  it('a token of the single-slot format names no session', () => {
    const singleSlot = randomBytes(48).toString('base64url');
    const sessionId = new Types.ObjectId().toHexString();
    const secret = randomBytes(48).toString('base64url');

    expect(singleSlot).toHaveLength(64);
    expect(sessionIdOf(singleSlot)).toBeNull();
    expect(sessionIdOf(`${sessionId}.${secret}.${secret}`)).toBeNull();
    expect(sessionIdOf(`${sessionId}.${secret.slice(1)}`)).toBeNull();
    expect(sessionIdOf(`${sessionId.toUpperCase()}.${secret}`)).toBeNull();
    expect(sessionIdOf('')).toBeNull();
    expect(sessionIdOf(undefined)).toBeNull();
  });

  it('the stored hash is the SHA-256 of the whole token', () => {
    const { token, hash } = newSessionToken(new Types.ObjectId().toHexString());

    expect(hash).toBe(createHash('sha256').update(token).digest('hex'));
    expect(hashRefreshToken(token)).toBe(hash);
    expect(hash).not.toContain(token.split('.')[1]);
  });
});
