/**
 * Regression tests for MyRequests (P5-04, P5-05, P5-15, P5-20):
 * - Server-side pagination sends clicked page & limit=20
 * - API failure renders ErrorState with retry instead of empty state
 * - Copy button copies full requestId UUID rather than truncated slice
 * - Table configures horizontal overflow scrolling on narrow viewports
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { renderWithProviders } from '../../../test/test-utils';
import { axiosInstance } from '@api/data';
import { MyRequests } from '../MyRequests';

vi.mock('@api/data', () => ({
  axiosInstance: { get: vi.fn() },
}));

const FULL_UUID = '6f1c2a4e-8b0d-4c39-9d2e-0a7b3c5d1e2f';

const makeRequest = (n: number) => ({
  requestId:
    n === 1 ? FULL_UUID : `6f1c2a4e-8b0d-4c39-9d2e-0a7b3c5d00${String(n).padStart(2, '0')}`,
  requesterId: 'user-1',
  requesterEmail: 'user@example.com',
  status: 'ACTIVE',
  entitlements: [
    {
      catalogEntryId: `cat-${n}`,
      system: 'entra-id',
      entitlementName: `Entitlement ${n}`,
      justification: 'needed',
    },
  ],
  approvalSteps: [],
  createdAt: '2026-11-23T10:00:00.000Z',
});

describe('MyRequests audit regressions', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('uses server-side pagination and copies the full requestId UUID (P5-04, P5-15, P5-20)', async () => {
    vi.mocked(axiosInstance.get).mockImplementation((url: string) => {
      const page = Number(new URLSearchParams(url.split('?')[1]).get('page') ?? 1);
      return Promise.resolve({
        data: { data: [makeRequest(page)], total: 45 },
      });
    });

    const user = userEvent.setup();
    let copiedText = '';
    const origExecCommand = document.execCommand;
    document.execCommand = vi.fn(() => {
      copiedText = document.getSelection()?.toString() ?? '';
      return true;
    });
    try {
      renderWithProviders(<MyRequests />);

      expect(await screen.findByText('Entitlement 1')).toBeInTheDocument();
      expect(vi.mocked(axiosInstance.get).mock.calls[0][0]).toMatch(/page=1&limit=20/);

      const table = screen.getByText('Entitlement 1').closest('table')!;
      expect(table.closest('.ant-table-content')).toHaveStyle({ overflowX: 'auto' });

      const row = screen.getByText('Entitlement 1').closest('tr')!;
      await user.click(within(row).getByRole('button', { name: /copy/i }));
      expect(copiedText).toBe(FULL_UUID);

      await user.click(screen.getByTitle('2'));
      expect(await screen.findByText('Entitlement 2')).toBeInTheDocument();
      expect(
        vi
          .mocked(axiosInstance.get)
          .mock.calls.some(([url]) => String(url).includes('page=2&limit=20')),
      ).toBe(true);
    } finally {
      document.execCommand = origExecCommand;
    }
  }, 20_000);

  it('renders ErrorState instead of empty state when the list fails to load (P5-05)', async () => {
    vi.mocked(axiosInstance.get).mockRejectedValue(
      Object.assign(new Error('500'), {
        response: { status: 500, data: { message: 'Requests unavailable' } },
      }),
    );
    renderWithProviders(<MyRequests />);

    expect(await screen.findByText('Requests could not be loaded')).toBeInTheDocument();
    expect(screen.getByText('Requests unavailable')).toBeInTheDocument();
    expect(screen.queryByText('No access requests yet')).toBeNull();
  });
});
