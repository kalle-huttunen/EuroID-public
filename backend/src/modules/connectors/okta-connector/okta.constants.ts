/** Connector system identifier used in entitlement catalog and events. */
export const OKTA_SYSTEM = 'okta';

/** Okta API version prefix. */
export const OKTA_API_V1 = '/api/v1';

/** Default rate limit retry delay (ms) when no Retry-After header is present. */
export const DEFAULT_RATE_LIMIT_DELAY_MS = 1000;

/**
 * The form of the object ids Okta answers (a group's `id`, `00g` and 17 more): letters and digits
 * only, 20 of them in every id Okta shows. Okta does not document the format, so a longer id still
 * has the form; a group's name with a space, a hyphen or fewer than 20 characters does not.
 */
export const OKTA_ID_FORM = /^[A-Za-z0-9]{20,}$/;
