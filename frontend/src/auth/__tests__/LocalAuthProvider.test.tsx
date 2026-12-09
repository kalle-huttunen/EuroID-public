import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { LocalAuthProvider } from '../LocalAuthProvider';
import { useAuthContext } from '../auth-context';
import { axiosInstance } from '@api/data';
import { API_BASE } from '@api/constants';
import { queryClient } from '@api/query-client';
import { useConnectorStore } from '@stores/connector-store';
import { usePolicyDraftStore } from '@stores/policy-draft-store';

// Nobody is signed in: the session check is refused.
vi.mock('@api/data', () => ({
  axiosInstance: {
    get: vi.fn(() => Promise.reject({ response: { status: 401 } })),
    post: vi.fn(() => Promise.resolve({ data: {} })),
  },
}));

/** The handler the axios interceptor calls after a 401 it could not refresh. */
let on401: (() => unknown) | null = null;
vi.mock('../token-store', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../token-store')>()),
  setOn401: (handler: (() => unknown) | null) => {
    on401 = handler;
  },
}));

/** The dashboard with the account menu's Sign out action. */
function SignOutButton() {
  const { signoutRedirect } = useAuthContext();
  return (
    <>
      <p>dashboard</p>
      {signoutRedirect && (
        <button type="button" onClick={() => void signoutRedirect()}>
          Sign out
        </button>
      )}
    </>
  );
}

function LoginProbe() {
  const location = useLocation();
  return <p>sign-in page{location.search}</p>;
}

function renderAt(path: string) {
  // The provider reads the browser path; the router renders from its own entries.
  window.history.replaceState(null, '', path);
  render(
    <MemoryRouter initialEntries={[path]}>
      <LocalAuthProvider>
        <Routes>
          <Route path="/reset-password" element={<p>reset page</p>} />
          <Route path="/dashboard" element={<SignOutButton />} />
          <Route path="/login" element={<LoginProbe />} />
        </Routes>
      </LocalAuthProvider>
    </MemoryRouter>,
  );
}

describe('LocalAuthProvider after a refused session', () => {
  beforeEach(() => {
    on401 = null;
  });

  afterEach(() => {
    window.history.replaceState(null, '', '/');
  });

  // The reset page holds the token from the emailed link: sending its visitor to /login would
  // lose it.
  it('leaves a signed-out visitor on the password reset page', async () => {
    renderAt('/reset-password');
    await waitFor(() => expect(on401).not.toBeNull());

    // act: every state update and navigation the handler causes is applied before the check.
    await act(async () => {
      await on401!();
    });

    expect(screen.getByText('reset page')).toBeInTheDocument();
    expect(screen.queryByText('sign-in page')).not.toBeInTheDocument();
  });

  it('still sends an expired session on another page to the sign-in page', async () => {
    renderAt('/dashboard');
    await waitFor(() => expect(on401).not.toBeNull());

    await act(async () => {
      await on401!();
    });

    expect(await screen.findByText('sign-in page')).toBeInTheDocument();
  });

  // The server has already refused this tab, and the refresh cookie the browser holds now may be
  // the one another tab renewed a moment ago: posting it to /auth/logout would end that session.
  it('a session the server refused ends in this tab only: no sign-out request is sent', async () => {
    renderAt('/dashboard');
    await waitFor(() => expect(on401).not.toBeNull());
    vi.mocked(axiosInstance.post).mockClear();

    await act(async () => {
      await on401!();
    });

    expect(await screen.findByText('sign-in page')).toBeInTheDocument();
    expect(axiosInstance.post).not.toHaveBeenCalled();
  });

  it('the Sign out action still ends the session on the server', async () => {
    renderAt('/dashboard');
    await waitFor(() => expect(on401).not.toBeNull());
    vi.mocked(axiosInstance.post).mockClear();
    act(() => {
      window.dispatchEvent(
        new CustomEvent('euroid-login-success', {
          detail: {
            user: {
              id: 'admin-1',
              email: 'admin@tenant-a.example',
              name: 'Admin',
              role: 'super-admin',
              tenantId: 'tenant-a',
            },
          },
        }),
      );
    });

    await act(async () => {
      screen.getByRole('button', { name: 'Sign out' }).click();
    });

    expect(axiosInstance.post).toHaveBeenCalledWith(`${API_BASE}/auth/logout`);
    expect(await screen.findByText('sign-in page')).toBeInTheDocument();
  });
});

// 09 F2: one QueryClient serves the whole tab, and most query keys carry no user or tenant, so
// a next user signing in without a reload saw the previous user's cached rows.
describe('LocalAuthProvider signing out', () => {
  afterEach(() => {
    window.history.replaceState(null, '', '/');
    queryClient.clear();
  });

  it("drops the previous user's cached data, connectors and canvas draft when the session ends", async () => {
    queryClient.setQueryData(['access-requests', 'list'], [{ _id: 'request-of-tenant-x' }]);
    useConnectorStore.setState({
      installed: [{ connectorName: 'okta', config: {}, installedAt: '2026-11-01T00:00:00.000Z' }],
    });
    usePolicyDraftStore.setState({
      draftNodes: [{ id: 'n1', type: 'condition', data: {}, position: { x: 0, y: 0 } }],
    });
    renderAt('/dashboard');
    await waitFor(() => expect(on401).not.toBeNull());
    // The refused session check on mount clears too: seed again for the 401 path itself.
    queryClient.setQueryData(['access-requests', 'list'], [{ _id: 'request-of-tenant-x' }]);
    usePolicyDraftStore.setState({
      draftNodes: [{ id: 'n1', type: 'condition', data: {}, position: { x: 0, y: 0 } }],
    });

    await act(async () => {
      await on401!();
    });

    expect(queryClient.getQueryData(['access-requests', 'list'])).toBeUndefined();
    expect(useConnectorStore.getState().installed).toEqual([]);
    expect(usePolicyDraftStore.getState().draftNodes).toEqual([]);
  });
});

describe('LocalAuthProvider session resilience', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    on401 = null;
  });

  afterEach(() => {
    window.history.replaceState(null, '', '/');
  });

  it('skips /auth/me on /login?saml_error=... and leaves the visitor with query intact', async () => {
    renderAt('/login?saml_error=idp_failed');
    await waitFor(() => expect(on401).not.toBeNull());

    expect(axiosInstance.get).not.toHaveBeenCalledWith(expect.stringMatching(/\/auth\/me$/));

    await act(async () => {
      await on401!();
    });

    expect(screen.getByText('sign-in page?saml_error=idp_failed')).toBeInTheDocument();
  });

  it('does not wipe a newer euroid-login-success session when an earlier /auth/me rejects', async () => {
    let rejectMe!: (err: unknown) => void;
    vi.mocked(axiosInstance.get).mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectMe = reject;
        }),
    );

    renderAt('/dashboard');
    await waitFor(() => expect(typeof rejectMe).toBe('function'));

    act(() => {
      window.dispatchEvent(
        new CustomEvent('euroid-login-success', {
          detail: {
            token: 'fresh.jwt',
            user: {
              access_token: 'fresh.jwt',
              profile: {
                sub: 'u-fresh',
                email: 'fresh@tenant.example',
                name: 'Fresh',
                role: 'super-admin',
                roles: ['super-admin'],
                tenantId: 'tenant-1',
              },
            },
          },
        }),
      );
    });

    await act(async () => {
      rejectMe({ response: { status: 401 } });
    });

    expect(screen.getByText('dashboard')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Sign out' })).toBeInTheDocument();
  });

  it('does not sign out when /auth/me fails with 429 after sign-in', async () => {
    vi.mocked(axiosInstance.get).mockRejectedValueOnce({ response: { status: 429 } });
    renderAt('/dashboard');

    await waitFor(() => expect(axiosInstance.get).toHaveBeenCalled());
    expect(screen.queryByText(/sign-in page/)).not.toBeInTheDocument();
  });
});
