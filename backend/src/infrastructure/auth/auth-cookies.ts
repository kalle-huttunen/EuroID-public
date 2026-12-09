/**
 * httpOnly cookie helpers for FA-1 token storage migration.
 * Tokens stored in cookies are not accessible to JavaScript (XSS mitigation).
 */

import { Response } from 'express';
import { isDevOrTest } from '../config/runtime-env';

const ACCESS_TOKEN_MAX_AGE = 15 * 60; // 15 minutes
const DEFAULT_REFRESH_TOKEN_DAYS = 7;
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * How long a refresh token, and the cookie that carries it, lives after its last use:
 * REFRESH_TOKEN_EXPIRY_DAYS when it is a positive whole number of days, else 7 days. The session
 * store and the cookie both read it here, so the two cannot disagree.
 */
export function refreshTokenLifetimeMs(
  raw: string | undefined = process.env.REFRESH_TOKEN_EXPIRY_DAYS,
): number {
  const text = (raw ?? '').trim();
  const days = /^[0-9]+$/.test(text) ? Number(text) : 0;
  return (days > 0 ? days : DEFAULT_REFRESH_TOKEN_DAYS) * DAY_MS;
}

/** HTTPS only, except in development and test (http://localhost); read at each call. */
const isSecure = (): boolean => !isDevOrTest();

export function setAuthCookies(res: Response, accessToken: string, refreshToken: string): void {
  res.cookie('access_token', accessToken, {
    httpOnly: true,
    secure: isSecure(),
    sameSite: 'strict',
    path: '/',
    maxAge: ACCESS_TOKEN_MAX_AGE * 1000,
  });
  res.cookie('refresh_token', refreshToken, {
    httpOnly: true,
    secure: isSecure(),
    sameSite: 'strict',
    path: '/api/v1/auth',
    maxAge: refreshTokenLifetimeMs(),
  });
}

export function clearAuthCookies(res: Response): void {
  res.clearCookie('access_token', {
    path: '/',
    httpOnly: true,
    secure: isSecure(),
    sameSite: 'strict',
  });
  res.clearCookie('refresh_token', {
    path: '/api/v1/auth',
    httpOnly: true,
    secure: isSecure(),
    sameSite: 'strict',
  });
}
