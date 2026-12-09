import { maskEmails } from '../../activities/deprovision-failure';

const JWT_RE = /\beyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\b/g;
const BEARER_RE = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{4,}\b/gi;
const KV_SECRET_RE =
  /\b((?:access_?token|bearer_?token|refresh_?token|id_?token|api_?key|client_?secret|secret|password|token|authorization)\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;}\]]+)/gi;
// Matches E.164 / grouped phone strings while avoiding ISO dates (YYYY-MM-DD) and hex IDs.
const PHONE_IN_TEXT_RE =
  /(?<![A-Za-z0-9_-])(?:\+\d{1,3}[\s.-]?(?:\(?\d{1,4}\)?[\s.-]?){2,4}\d{2,4}|\(?\d{3}\)?[\s.-]\d{3}[\s.-]\d{4})(?![A-Za-z0-9_-])/g;

/**
 * Recursively redact keys matching `isSecret` across nested objects and arrays.
 */
export function redactSecrets(node: unknown, isSecret: (key: string) => boolean): unknown {
  if (Array.isArray(node)) {
    return node.map((item) => redactSecrets(item, isSecret));
  }
  if (node === null || typeof node !== 'object' || node instanceof Date) {
    return node;
  }
  const proto: unknown = Object.getPrototypeOf(node);
  if (proto !== Object.prototype && proto !== null) {
    return node;
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(node)) {
    out[k] = isSecret(k) ? '[REDACTED]' : redactSecrets(v, isSecret);
  }
  return out;
}

/** Mask inline email addresses across nested objects and arrays. */
export function maskEmailsDeep(node: unknown): unknown {
  if (typeof node === 'string') return maskEmails(node);
  if (Array.isArray(node)) return node.map(maskEmailsDeep);
  if (node === null || typeof node !== 'object') return node;
  const proto: unknown = Object.getPrototypeOf(node);
  if (proto !== Object.prototype && proto !== null) return node;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(node)) out[k] = maskEmailsDeep(v);
  return out;
}

/**
 * Mask email addresses, phone numbers, bearer tokens, JWTs, and secret key=value pairs in
 * error messages and stack traces before returning dead-letter entries via HTTP.
 */
export function maskErrorText(text?: string): string | undefined {
  if (typeof text !== 'string') return text;
  return maskEmails(text)
    .replace(BEARER_RE, '$1 [REDACTED]')
    .replace(JWT_RE, '[REDACTED]')
    .replace(KV_SECRET_RE, '$1[REDACTED]')
    .replace(PHONE_IN_TEXT_RE, '[PHONE_REDACTED]');
}
