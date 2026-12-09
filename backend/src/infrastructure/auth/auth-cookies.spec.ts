import type { Response } from 'express';
import { refreshTokenLifetimeMs, setAuthCookies } from './auth-cookies';

/** The session cookies go over HTTPS only, everywhere but development and test. */
describe('setAuthCookies', () => {
  const saved = process.env.NODE_ENV;
  afterEach(() => {
    process.env.NODE_ENV = saved;
  });

  const secureFlags = () => {
    const cookie = jest.fn();
    setAuthCookies({ cookie } as unknown as Response, 'access', 'refresh');
    return cookie.mock.calls.map(([, , options]) => (options as { secure: boolean }).secure);
  };

  it.each(['production', 'staging', 'pre-prod'])('sets secure cookies in %s', (nodeEnv) => {
    process.env.NODE_ENV = nodeEnv;
    expect(secureFlags()).toEqual([true, true]);
  });

  it('sets secure cookies when NODE_ENV is unset', () => {
    delete process.env.NODE_ENV;
    expect(secureFlags()).toEqual([true, true]);
  });

  it('leaves secure off in development, for http://localhost', () => {
    process.env.NODE_ENV = 'development';
    expect(secureFlags()).toEqual([false, false]);
  });
});

/** The refresh cookie must not outlive, or die before, the refresh token it carries. */
describe('the refresh cookie lifetime', () => {
  const DAY_MS = 24 * 60 * 60 * 1000;
  const saved = process.env.REFRESH_TOKEN_EXPIRY_DAYS;
  afterEach(() => {
    if (saved === undefined) delete process.env.REFRESH_TOKEN_EXPIRY_DAYS;
    else process.env.REFRESH_TOKEN_EXPIRY_DAYS = saved;
  });

  const refreshMaxAge = (): number => {
    const cookie = jest.fn();
    setAuthCookies({ cookie } as unknown as Response, 'access', 'refresh');
    const call = cookie.mock.calls.find(([name]) => name === 'refresh_token');
    return (call?.[2] as { maxAge: number }).maxAge;
  };

  it('the refresh cookie lives REFRESH_TOKEN_EXPIRY_DAYS, and 7 days when it is unset', () => {
    process.env.REFRESH_TOKEN_EXPIRY_DAYS = '3';
    expect(refreshMaxAge()).toBe(3 * DAY_MS);
    expect(refreshTokenLifetimeMs()).toBe(3 * DAY_MS);
    delete process.env.REFRESH_TOKEN_EXPIRY_DAYS;
    expect(refreshMaxAge()).toBe(7 * DAY_MS);
    expect(refreshTokenLifetimeMs()).toBe(7 * DAY_MS);
  });

  it.each(['0', '-1', 'abc', '', '1.5'])(
    'a lifetime that is no positive whole number of days counts as 7 days (%p)',
    (raw) => {
      process.env.REFRESH_TOKEN_EXPIRY_DAYS = raw;
      expect(refreshMaxAge()).toBe(7 * DAY_MS);
      expect(refreshTokenLifetimeMs(raw)).toBe(7 * DAY_MS);
    },
  );
});
