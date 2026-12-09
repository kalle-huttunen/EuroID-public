/**
 * Module-level token store for axios interceptors.
 * Auth providers (OIDC or Dev) call setAccessToken when auth state changes.
 * Axios interceptors use getAccessToken() - they cannot access React context.
 * No refresh token is kept here: a console sign-in's refresh token lives only in its httpOnly
 * cookie, the one copy every tab of the browser shares (api/data.ts refreshes with it).
 */
let token: string | null = null;
let tenantId: string | null = null;
let on401: (() => void | Promise<void>) | null = null;

export const setAccessToken = (t: string | null) => {
  token = t;
};

export const getAccessToken = () => token;

export const setTenantId = (id: string | null) => {
  tenantId = id;
};

export const getTenantId = () => tenantId;

export const setOn401 = (callback: (() => void | Promise<void>) | null) => {
  on401 = callback;
};

export const getOn401 = () => on401;

/** Clear all tokens from in-memory store (used on logout). */
export const clearTokens = () => {
  token = null;
  tenantId = null;
};
