/**
 * The sentence an Entra ID connection test answers per failure (entraConnectionError): built from
 * codes, never from upstream text, so an admin learns what to fix and nothing else leaks.
 */
import { HttpStatus } from '@nestjs/common';
import { BrokenCircuitError } from 'cockatiel';
import { RateLimitedException } from '@shared/errors/rate-limited.exception';
import {
  EntraGraphException,
  EntraSignInRefusedException,
  UNKNOWN_CONNECTION_ERROR,
  aadErrorCodes,
  entraConnectionError,
  graphErrorCode,
} from './entra-connection-errors';

describe('aadErrorCodes', () => {
  it('reads error_codes, else the AADSTS codes the description names', () => {
    expect(aadErrorCodes({ error_codes: [7000215, 'x'] })).toEqual([7000215]);
    expect(aadErrorCodes({ error_description: 'AADSTS90002: Tenant not found.' })).toEqual([90002]);
    expect(aadErrorCodes(undefined)).toEqual([]);
  });
});

describe('graphErrorCode', () => {
  it('keeps a plain code name only', () => {
    expect(graphErrorCode({ error: { code: 'Authorization_RequestDenied' } })).toBe(
      'Authorization_RequestDenied',
    );
    expect(graphErrorCode({ error: { code: 'x <script>' } })).toBeUndefined();
    expect(graphErrorCode({ error: 'invalid_client' })).toBeUndefined();
  });
});

describe('entraConnectionError', () => {
  const refused = (status: number, codes: number[]) =>
    entraConnectionError(new EntraSignInRefusedException(status, codes));
  const graph = (status: number | undefined, code?: string) =>
    entraConnectionError(
      new EntraGraphException(
        'Entra API Error: {"message":"secret"}',
        HttpStatus.BAD_REQUEST,
        status,
        code,
      ),
    );

  it('tells an expired secret from a wrong one', () => {
    expect(refused(401, [7000222])).toMatch(
      /^The client secret has expired: .*\(AADSTS7000222\)\.$/,
    );
    expect(refused(401, [7000215])).toMatch(/^Entra ID refused the client secret/);
  });

  it('names each tenant-not-found code as a wrong tenant ID', () => {
    for (const code of [90002, 900023, 50128]) {
      expect(refused(400, [code])).toMatch(/^Entra ID knows no tenant with this Tenant ID/);
    }
  });

  it('names an unknown code, or none, and says what to check', () => {
    expect(refused(400, [12345])).toBe(
      'Entra ID refused the sign-in (AADSTS12345): check the Tenant ID, Client ID and Client ' +
        'Secret of the app registration.',
    );
    expect(refused(400, [])).toMatch(/^Entra ID refused the sign-in \(HTTP 400\)/);
  });

  it('answers a Graph failure by its status and code, never its message', () => {
    expect(graph(403, 'Authorization_RequestDenied')).toMatch(/grant admin consent/);
    expect(graph(401)).toMatch(/^Signed in, but Microsoft Graph refused the token \(HTTP 401\)/);
    expect(graph(503)).toMatch(/^Entra ID did not answer, or answered with a server error/);
    expect(graph(undefined)).toMatch(/^Entra ID did not answer/);
    expect(graph(404)).toBe('Microsoft Graph answered HTTP 404 to the connection test.');
    expect(graph(400)).not.toContain('secret');
  });

  it('names throttling and a paused circuit', () => {
    expect(entraConnectionError(new RateLimitedException(1000, 'entra-id'))).toMatch(/throttling/);
    expect(entraConnectionError(new BrokenCircuitError())).toMatch(/paused after repeated/);
  });

  it('gives a fixed sentence for an error of no known kind', () => {
    expect(entraConnectionError(new Error('client_secret=abc'))).toBe(UNKNOWN_CONNECTION_ERROR);
  });
});
