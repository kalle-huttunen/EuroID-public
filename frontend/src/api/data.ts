import axios, { type InternalAxiosRequestConfig } from 'axios';
import { API_BASE } from './constants';
import { getAccessToken, getOn401, getTenantId, setAccessToken } from '../auth/token-store';

/** Shared axios instance. baseURL is empty because callers build full paths
 * (e.g. /api/v1/identity) via API_BASE — setting baseURL here would cause
 * doubled /api/v1/api/v1/... URLs.
 * FA-1: withCredentials sends httpOnly auth cookies automatically. */
export const axiosInstance = axios.create({
  baseURL: '',
  withCredentials: true,
});

axiosInstance.interceptors.request.use((config) => {
  // FA-1: Prefer Bearer header when token in memory (API clients); browser uses cookies via withCredentials
  const token = getAccessToken();
  if (token && config.headers) {
    config.headers.Authorization = `Bearer ${token}`;
  }
  const tenantId = getTenantId();
  if (tenantId && config.headers) {
    config.headers['X-Tenant-Id'] = tenantId;
  }
  return config;
});

/**
 * Sign-in calls made without a session: their 401 is a refused credential (a wrong password or
 * code, a used SAML code), so there is no session to refresh and nobody to sign out.
 */
const SIGN_IN_PATHS = ['/auth/login', '/auth/mfa/challenge', '/auth/saml/exchange'].map(
  (path) => `${API_BASE}${path}`,
);

let isRefreshing = false;
/** Requests that answered 401 while a refresh was running; each is released when it ends. */
let refreshQueue: Array<(accessToken: string | null, refused: boolean) => void> = [];

function releaseQueue(accessToken: string | null, refused: boolean) {
  const waiting = refreshQueue;
  refreshQueue = [];
  for (const release of waiting) release(accessToken, refused);
}

type RetriableRequest = InternalAxiosRequestConfig & { _retry?: boolean };

/** The request again after a refresh, with the new access token when the refresh answered one. */
function retryWith(request: RetriableRequest, accessToken: string | null) {
  if (accessToken && request.headers) {
    request.headers.Authorization = `Bearer ${accessToken}`;
  }
  request._retry = true;
  return axiosInstance.request(request);
}

/** One sign-out at a time: requests refused together end the tab once. */
let signingOut: Promise<void> | null = null;

/**
 * The session is refused: on401 signs this tab out (LocalAuthProvider, locally) or renews it (OIDC
 * silent renewal). A request is retried only when that left an access token.
 */
async function signOutOrRenew(request: RetriableRequest, error: unknown) {
  const on401 = getOn401();
  if (!on401) throw error;
  try {
    signingOut ??= Promise.resolve(on401()).finally(() => {
      signingOut = null;
    });
    await signingOut;
  } catch {
    // Silent renewal failed, callback may have redirected to login
    throw error;
  }
  if (!getAccessToken()) throw error;
  request._retry = true;
  return axiosInstance.request(request);
}

/**
 * The refresh was refused. Another tab may have refreshed a moment earlier and renewed the
 * cookies every tab shares, so the request is retried once on the cookies alone: the stale
 * Bearer header goes. Only a 401 on that retry ends the session; any other failure (no network)
 * goes to the caller.
 */
async function retryOnCookies(request: RetriableRequest) {
  if (request.headers) delete request.headers.Authorization;
  request._retry = true;
  try {
    return await axiosInstance.request(request);
  } catch (retryError) {
    if ((retryError as { response?: { status?: number } })?.response?.status !== 401) {
      throw retryError;
    }
    return signOutOrRenew(request, retryError);
  }
}

axiosInstance.interceptors.response.use(
  (response) => response,
  async (error) => {
    const originalRequest: RetriableRequest | undefined = error.config;
    if (
      error.response?.status !== 401 ||
      !originalRequest ||
      originalRequest._retry ||
      SIGN_IN_PATHS.includes(originalRequest.url ?? '')
    ) {
      return Promise.reject(error);
    }

    if (isRefreshing) {
      return new Promise((resolve, reject) => {
        refreshQueue.push((accessToken, refused) => {
          const retried = refused
            ? retryOnCookies(originalRequest)
            : retryWith(originalRequest, accessToken);
          retried.then(resolve, reject);
        });
      });
    }

    isRefreshing = true;
    originalRequest._retry = true;

    // The refresh token travels only in its httpOnly cookie, the one copy every tab shares.
    let accessToken: string | null;
    try {
      const { data } = await axios.post(
        `${API_BASE}/auth/refresh`,
        {},
        { timeout: 5000, withCredentials: true },
      );
      accessToken = data.access_token ?? null;
      if (accessToken) setAccessToken(accessToken);
    } catch {
      setAccessToken(null);
      isRefreshing = false;
      releaseQueue(null, true);
      return retryOnCookies(originalRequest);
    }
    isRefreshing = false;
    releaseQueue(accessToken, false);
    return retryWith(originalRequest, accessToken);
  },
);
