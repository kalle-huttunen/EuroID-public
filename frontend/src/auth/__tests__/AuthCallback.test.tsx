import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { useAuth } from 'react-oidc-context';
import { AuthCallback } from '../AuthCallback';
import { setReturnUrl } from '../return-url-store';

vi.mock('react-oidc-context', () => ({
  useAuth: vi.fn(),
}));

const mockNavigate = vi.fn();
vi.mock('react-router-dom', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-router-dom')>()),
  useNavigate: () => mockNavigate,
}));

describe('AuthCallback', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.sessionStorage.clear();
  });

  it('redirects to the stored returnUrl once even under React.StrictMode', async () => {
    setReturnUrl('/identities?tab=drift');
    vi.mocked(useAuth).mockReturnValue({
      isLoading: false,
      error: undefined,
      isAuthenticated: true,
      signinRedirect: vi.fn(),
    } as unknown as ReturnType<typeof useAuth>);

    render(
      <React.StrictMode>
        <MemoryRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>
          <AuthCallback />
        </MemoryRouter>
      </React.StrictMode>,
    );

    await waitFor(() => expect(mockNavigate).toHaveBeenCalled());
    expect(mockNavigate.mock.calls).toEqual([['/identities?tab=drift', { replace: true }]]);
  });
});
