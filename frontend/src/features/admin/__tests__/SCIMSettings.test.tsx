/**
 * r2-08 N5: with the relative API_BASE every deployment uses (/api/v1), new URL(API_BASE) threw
 * and the page showed the placeholder https://your-euroid-domain/scim/v2/ to copy into the IdP.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { renderWithProviders } from '../../../test/test-utils';
import { SCIMSettings } from '../SCIMSettings';

const mockGet = vi.fn();
const mockPost = vi.fn();
vi.mock('@api/data', () => ({
  axiosInstance: {
    get: (...args: unknown[]) => mockGet(...args),
    post: (...args: unknown[]) => mockPost(...args),
    delete: vi.fn(),
  },
}));

beforeEach(() => {
  mockGet.mockReset().mockResolvedValue({ data: [] });
  mockPost.mockReset();
});

describe('SCIMSettings', { timeout: 20_000 }, () => {
  it("shows the console's own origin as the SCIM base URL", async () => {
    renderWithProviders(<SCIMSettings />);

    expect(await screen.findByText(`${window.location.origin}/scim/v2/`)).toBeInTheDocument();
    expect(screen.queryByText(/your-euroid-domain/)).toBeNull();
  });

  it('shows Expires column, marks expired tokens, and excludes expired tokens from active count (P2-17)', async () => {
    mockGet.mockResolvedValueOnce({
      data: [
        {
          id: 't-1',
          name: 'Active Token',
          createdBy: 'longadminemail@corp.example',
          createdAt: '2026-10-01T00:00:00.000Z',
          expiresAt: '2028-01-01T00:00:00.000Z',
          status: 'active',
          scopes: ['Users:read'],
        },
        {
          id: 't-2',
          name: 'Stale Token',
          createdBy: 'admin@corp.example',
          createdAt: '2026-01-01T00:00:00.000Z',
          expiresAt: '2026-02-01T00:00:00.000Z',
          status: 'active',
          scopes: ['Users:read'],
        },
      ],
    });

    renderWithProviders(<SCIMSettings />);

    expect(await screen.findByText('Active Token')).toBeInTheDocument();
    expect(screen.getByRole('columnheader', { name: 'Expires' })).toBeInTheDocument();
    expect(screen.getByText('Expired')).toBeInTheDocument();
    expect(screen.getByText(/1 active/)).toBeInTheDocument();
  });

  it('renders ErrorState when fetching tokens fails (P2-17)', async () => {
    mockGet.mockRejectedValueOnce(new Error('500 Server Error'));
    renderWithProviders(<SCIMSettings />);
    expect(await screen.findByText(/Could not load SCIM tokens/)).toBeInTheDocument();
  });

  it('rejects whitespace names without showing the API error toast (P2-17)', async () => {
    mockGet.mockResolvedValueOnce({ data: [] });
    const user = userEvent.setup();
    renderWithProviders(<SCIMSettings />);
    await user.click(await screen.findByRole('button', { name: /Generate token/i }));

    await user.type(screen.getByLabelText(/Token Name/i), '   ');
    await user.click(screen.getByRole('button', { name: /^Generate$/ }));

    await waitFor(() => expect(screen.getByText('Token name is required')).toBeInTheDocument());
    expect(screen.queryByText(/Failed to generate token/)).toBeNull();
    expect(mockPost).not.toHaveBeenCalled();
  });
});
