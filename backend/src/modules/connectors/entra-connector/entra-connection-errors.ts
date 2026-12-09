/**
 * What an Entra ID connection test answers when it fails (EntraDiscoveryService.connectionProblem,
 * POST /connectors/entra-id/health-check): one fixed sentence per cause an admin can fix, so a
 * wrong client secret, a wrong tenant ID, a wrong client ID and missing admin consent read
 * differently. The sentences are built from status codes and Entra ID error codes only, never
 * from the answer's text, so no credential, token or upstream message reaches the answer, the log
 * or the audit trail.
 *
 * EntraClient throws the two exceptions below: the token endpoint's refusal and a Graph failure
 * keep their message and HTTP status (every other caller classifies them as before) and carry the
 * codes this mapping reads.
 */
import { HttpException, HttpStatus, UnauthorizedException } from '@nestjs/common';
import { BrokenCircuitError } from 'cockatiel';
import { ConnectorException } from '@shared/exceptions/domain-exceptions';
import { RateLimitedException } from '@shared/errors/rate-limited.exception';

/** The token endpoint refused the credentials (a 4xx other than 429). */
export class EntraSignInRefusedException extends UnauthorizedException {
  constructor(
    /** The token endpoint's HTTP status. */
    readonly upstreamStatus: number,
    /** The AADSTS error codes of its answer (`error_codes`), numbers only. */
    readonly aadCodes: number[],
  ) {
    super('Could not authenticate with Entra ID');
  }
}

/** A Graph call failed: the ConnectorException EntraClient always threw, with Graph's status. */
export class EntraGraphException extends ConnectorException {
  constructor(
    message: string,
    statusCode: HttpStatus,
    /** Graph's HTTP status; undefined when there was no answer. */
    readonly upstreamStatus?: number,
    /** Graph's error code (`error.code`, e.g. Authorization_RequestDenied), when it is a name. */
    readonly graphCode?: string,
  ) {
    super(message, statusCode);
  }
}

/** The AADSTS codes of a token endpoint answer: `error_codes`, else those named in its text. */
export function aadErrorCodes(data: unknown): number[] {
  const body = (typeof data === 'object' && data !== null ? data : {}) as Record<string, unknown>;
  if (Array.isArray(body.error_codes)) {
    return body.error_codes.filter((c): c is number => Number.isInteger(c));
  }
  const text = typeof body.error_description === 'string' ? body.error_description : '';
  return [...text.matchAll(/AADSTS(\d{1,9})/g)].map((m) => Number(m[1]));
}

/** Graph's error code when it is a plain name (nothing else of the answer is shown). */
export function graphErrorCode(data: unknown): string | undefined {
  const error = (data as { error?: { code?: unknown } } | undefined)?.error;
  const code = typeof error === 'object' && error !== null ? error.code : undefined;
  return typeof code === 'string' && /^[A-Za-z_]{1,64}$/.test(code) ? code : undefined;
}

/** For an error of no known kind; the caller logs its kind (unknownErrorKind), never its text. */
export const UNKNOWN_CONNECTION_ERROR =
  'The connection test failed: the API log names the kind of error.';

/** A name or code as graphErrorCode accepts one: letters and underscores only. */
const PLAIN_NAME = /^[A-Za-z_]{1,64}$/;

/**
 * What the log says about an error of no known kind: its class, its HTTP status when it has one
 * and its code (a Node error code such as ECONNRESET) when that is a plain name. Never its
 * message, which can carry upstream text.
 */
export function unknownErrorKind(error: unknown): string {
  if (!(error instanceof Error)) return `a thrown ${typeof error}`;
  const name = error.constructor?.name;
  const parts = [name && PLAIN_NAME.test(name) ? name : 'Error'];
  if (error instanceof HttpException) parts.push(`HTTP ${error.getStatus()}`);
  const code = (error as { code?: unknown }).code;
  if (typeof code === 'string' && PLAIN_NAME.test(code)) parts.push(`code ${code}`);
  return parts.join(', ');
}

const CHECK_ALL = 'check the Tenant ID, Client ID and Client Secret of the app registration';

/** AADSTS codes of the token endpoint, and what the admin fixes for each. */
const SIGN_IN_REASONS: ReadonlyArray<[readonly number[], string]> = [
  [
    [7000215],
    "Entra ID refused the client secret: enter the secret's Value (not its Secret ID) from the " +
      "app registration's Certificates & secrets",
  ],
  [
    [7000222],
    'The client secret has expired: create a new secret in the app registration and enter its value',
  ],
  [
    [700016],
    'Entra ID knows no application with this Client ID in the tenant: check the Application ' +
      '(client) ID, and that the app is registered in this tenant',
  ],
  [
    [90002, 900023, 50128],
    'Entra ID knows no tenant with this Tenant ID: enter the Directory (tenant) ID from the ' +
      "app registration's Overview",
  ],
  [
    [65001],
    'The app has no admin consent in this tenant: grant admin consent for its Microsoft Graph ' +
      'application permissions (API permissions, Grant admin consent)',
  ],
];

function signInRefused(e: EntraSignInRefusedException): string {
  const code = e.aadCodes[0];
  const known = SIGN_IN_REASONS.find(([codes]) => e.aadCodes.some((c) => codes.includes(c)));
  if (known) return `${known[1]} (AADSTS${e.aadCodes.find((c) => known[0].includes(c))}).`;
  const what = code !== undefined ? `AADSTS${code}` : `HTTP ${e.upstreamStatus}`;
  return `Entra ID refused the sign-in (${what}): ${CHECK_ALL}.`;
}

function graphFailed(e: EntraGraphException): string {
  const status = e.upstreamStatus;
  const code = e.graphCode ? `, ${e.graphCode}` : '';
  if (status === 403) {
    return (
      `Signed in, but Microsoft Graph refused to read the directory (HTTP 403${code}): grant ` +
      "admin consent for the app's Microsoft Graph application permissions (API permissions, " +
      'Grant admin consent).'
    );
  }
  if (status === 401) {
    return (
      `Signed in, but Microsoft Graph refused the token (HTTP 401${code}): check that the app ` +
      'has Microsoft Graph application permissions with admin consent in this tenant.'
    );
  }
  if (status === undefined || status >= 500) {
    return 'Entra ID did not answer, or answered with a server error: try again later.';
  }
  return `Microsoft Graph answered HTTP ${status}${code} to the connection test.`;
}

/**
 * The sentence for a failed connection test. A ConnectorException other than a Graph failure is
 * EntraClient's own configuration message (an incomplete config names the empty fields, a
 * missing one says how to install it): it is shown as it is. Anything else is a fixed sentence.
 */
export function entraConnectionError(error: unknown): string {
  if (error instanceof EntraSignInRefusedException) return signInRefused(error);
  if (error instanceof EntraGraphException) return graphFailed(error);
  if (error instanceof RateLimitedException) {
    return 'Entra ID is throttling requests from this app: try again in a minute.';
  }
  if (error instanceof BrokenCircuitError) {
    return (
      'Calls to Entra ID with this tenant and app are paused after repeated failures: try ' +
      'again in a minute.'
    );
  }
  if (error instanceof ConnectorException) {
    const response = (error as HttpException).getResponse() as { message?: unknown };
    if (typeof response?.message === 'string') return response.message;
  }
  return UNKNOWN_CONNECTION_ERROR;
}
