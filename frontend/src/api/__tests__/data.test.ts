import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import axios, { type InternalAxiosRequestConfig } from 'axios';
import * as tokenStore from '../../auth/token-store';
import { axiosInstance } from '../data';

vi.mock('axios', async () => {
  const actual = await vi.importActual<typeof axios>('axios');
  const mockPost = vi.fn();
  const mockAdapter = (config: { _retry?: boolean; headers?: Record<string, string> }) => {
    if (!config._retry) {
      return Promise.reject({
        response: { status: 401 },
        config: { ...config, headers: config.headers || {} },
      });
    }
    return Promise.resolve({ data: { ok: true }, status: 200, config });
  };
  return {
    default: {
      ...actual,
      create: (config?: Record<string, unknown>) => {
        const instance = actual.default.create(config);
        instance.defaults.adapter = mockAdapter as never;
        return instance;
      },
      post: mockPost,
    },
  };
});

const mockAxiosPost = vi.mocked(axios.post);

describe('API data.ts - Axios interceptor token refresh', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(tokenStore, 'setAccessToken');
    vi.spyOn(tokenStore, 'getOn401').mockReturnValue(null);
    vi.spyOn(tokenStore, 'getAccessToken').mockReturnValue(null);
    vi.spyOn(tokenStore, 'getTenantId').mockReturnValue(null);
    localStorage.clear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  type Sent = InternalAxiosRequestConfig & { _retry?: boolean };

  /**
   * One request's own server: the first attempt answers 401 (the access token has expired), each
   * retry what `retry` gives. Every attempt is kept in `sent`.
   */
  function expiredThen(retry: (config: Sent) => Promise<unknown>) {
    const sent: Sent[] = [];
    const adapter = (config: Sent) => {
      sent.push({ ...config, headers: { ...config.headers } as never });
      if (!config._retry) {
        return Promise.reject({ response: { status: 401 }, config });
      }
      return retry(config);
    };
    return { sent, adapter: adapter as never };
  }

  const ok = (config: Sent) =>
    Promise.resolve({ data: { ok: true }, status: 200, statusText: 'OK', headers: {}, config });
  const refused = (config: Sent) => Promise.reject({ response: { status: 401 }, config });

  // The cookie is the one copy every tab shares and the server keeps current; a copy in a tab's
  // memory is stale as soon as another tab refreshes.
  it('a 401 refreshes with the cookie alone and retries the request', async () => {
    mockAxiosPost.mockResolvedValue({
      data: { access_token: 'new-access', refresh_token: 'new-refresh' },
      status: 200,
    } as never);

    const result = await axiosInstance.get('/api/v1/identity');

    expect(mockAxiosPost).toHaveBeenCalledWith(
      expect.stringContaining('/auth/refresh'),
      {},
      expect.objectContaining({ timeout: 5000, withCredentials: true }),
    );
    expect(tokenStore.setAccessToken).toHaveBeenCalledWith('new-access');
    expect(result.data).toEqual({ ok: true });
  });

  it('keeps no refresh token in the page', () => {
    expect(tokenStore).not.toHaveProperty('setRefreshToken');
    expect(tokenStore).not.toHaveProperty('getRefreshToken');
  });

  it('concurrent 401s queue and resolve after single refresh', async () => {
    mockAxiosPost.mockResolvedValue({
      data: { access_token: 'new-access', refresh_token: 'new-refresh' },
      status: 200,
    } as never);

    const [res1, res2] = await Promise.all([
      axiosInstance.get('/api/v1/identity'),
      axiosInstance.get('/api/v1/identity'),
    ]);

    expect(mockAxiosPost).toHaveBeenCalledTimes(1);
    expect(res1.data).toEqual({ ok: true });
    expect(res2.data).toEqual({ ok: true });
  });

  // r2-09 N5: a refused sign-in is a wrong password, not an expired session.
  it.each(['/api/v1/auth/login', '/api/v1/auth/mfa/challenge', '/api/v1/auth/saml/exchange'])(
    'passes a 401 of %s to the caller without a refresh or the sign-out handler',
    async (path) => {
      const on401 = vi.fn();
      vi.mocked(tokenStore.getOn401).mockReturnValue(on401);

      await expect(axiosInstance.post(path, {})).rejects.toMatchObject({
        response: { status: 401 },
      });

      expect(mockAxiosPost).not.toHaveBeenCalled();
      expect(on401).not.toHaveBeenCalled();
    },
  );

  // Two tabs refreshed at once: the other tab's refresh won and renewed the cookies both share.
  it('a tab whose refresh is refused retries its request on the cookies another tab renewed, and signs nobody out', async () => {
    const on401 = vi.fn();
    vi.mocked(tokenStore.getOn401).mockReturnValue(on401);
    vi.mocked(tokenStore.getAccessToken).mockReturnValueOnce('expired-access');
    mockAxiosPost.mockRejectedValue({ response: { status: 401 } });
    const { sent, adapter } = expiredThen(ok);

    const result = await axiosInstance.get('/api/v1/identity', { adapter });

    expect(result.data).toEqual({ ok: true });
    expect(on401).not.toHaveBeenCalled();
    expect(sent).toHaveLength(2);
    expect(sent[0].headers.Authorization).toBe('Bearer expired-access');
    expect(sent[1].headers.Authorization).toBeUndefined();
    expect(tokenStore.setAccessToken).toHaveBeenCalledWith(null);
  });

  it('signs out only when the retried request is refused as well', async () => {
    const on401 = vi.fn();
    vi.mocked(tokenStore.getOn401).mockReturnValue(on401);
    mockAxiosPost.mockRejectedValue({ response: { status: 401 } });
    const { sent, adapter } = expiredThen(refused);

    await expect(axiosInstance.get('/api/v1/identity', { adapter })).rejects.toMatchObject({
      response: { status: 401 },
    });

    expect(sent).toHaveLength(2);
    expect(on401).toHaveBeenCalledTimes(1);
  });

  it('a retry that fails without an answer goes to the caller and signs nobody out', async () => {
    const on401 = vi.fn();
    vi.mocked(tokenStore.getOn401).mockReturnValue(on401);
    mockAxiosPost.mockRejectedValue({ response: { status: 401 } });
    const offline = new Error('Network Error');
    const { adapter } = expiredThen(() => Promise.reject(offline));

    await expect(axiosInstance.get('/api/v1/identity', { adapter })).rejects.toBe(offline);

    expect(on401).not.toHaveBeenCalled();
  });

  it('requests waiting for a refused refresh are retried too', async () => {
    const on401 = vi.fn();
    vi.mocked(tokenStore.getOn401).mockReturnValue(on401);
    let refuseRefresh!: (reason: unknown) => void;
    mockAxiosPost.mockReturnValue(
      new Promise((_resolve, reject) => {
        refuseRefresh = reject;
      }) as never,
    );
    const first = expiredThen(ok);
    const second = expiredThen(ok);

    const both = Promise.all([
      axiosInstance.get('/api/v1/identity', { adapter: first.adapter }),
      axiosInstance.get('/api/v1/roles', { adapter: second.adapter }),
    ]);
    await vi.waitFor(() => expect(second.sent).toHaveLength(1));
    refuseRefresh({ response: { status: 401 } });
    const [res1, res2] = await both;

    expect(mockAxiosPost).toHaveBeenCalledTimes(1);
    expect(res1.data).toEqual({ ok: true });
    expect(res2.data).toEqual({ ok: true });
    expect(second.sent).toHaveLength(2);
    expect(on401).not.toHaveBeenCalled();
  });

  it('failed refresh clears tokens', async () => {
    mockAxiosPost.mockRejectedValue(new Error('Refresh failed'));
    const { adapter } = expiredThen(refused);

    await expect(axiosInstance.get('/api/v1/identity', { adapter })).rejects.toMatchObject({
      response: { status: 401 },
    });

    expect(tokenStore.setAccessToken).toHaveBeenCalledWith(null);
    expect(localStorage.getItem('euroid_token')).toBeNull();
    expect(localStorage.getItem('euroid_refresh_token')).toBeNull();
  });
});

describe('API data.ts - request headers', () => {
  beforeEach(() => tokenStore.clearTokens());
  afterEach(() => tokenStore.clearTokens());

  /** Headers of one GET as the request interceptor leaves them; answered without the network. */
  async function headersSent() {
    let sent: InternalAxiosRequestConfig | undefined;
    await axiosInstance.get('/api/v1/identity', {
      adapter: async (config) => {
        sent = config;
        return { data: {}, status: 200, statusText: 'OK', headers: {}, config };
      },
    });
    return sent!.headers;
  }

  it('sends the access token as a Bearer header and the tenant as X-Tenant-Id', async () => {
    tokenStore.setAccessToken('access-123');
    tokenStore.setTenantId('tenant-a');

    const headers = await headersSent();

    expect(headers.Authorization).toBe('Bearer access-123');
    expect(headers['X-Tenant-Id']).toBe('tenant-a');
  });

  it('sends neither header while no token or tenant is set', async () => {
    const headers = await headersSent();

    expect(headers.Authorization).toBeUndefined();
    expect(headers['X-Tenant-Id']).toBeUndefined();
  });
});
