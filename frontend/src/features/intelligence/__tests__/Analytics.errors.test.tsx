/**
 * 08 F7: when the analytics calls failed, each card showed its empty state, so a failed
 * offboardings call read as "No departures scheduled in the next 30 days".
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import React from 'react';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { message } from 'antd';
import { renderWithProviders, mockAuthValue } from '../../../test/test-utils';
import { Analytics } from '../Analytics';

vi.mock('recharts', () => ({
  ResponsiveContainer: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  BarChart: ({ children }: { children: React.ReactNode }) => (
    <div data-testid="bar-chart">{children}</div>
  ),
  Bar: ({ children, cursor }: { children: React.ReactNode; cursor?: string }) => (
    <div data-testid="recharts-bar" data-cursor={cursor ?? ''}>
      {children}
    </div>
  ),
  Cell: ({ fill }: { fill?: string }) => <div data-testid="recharts-cell" data-fill={fill} />,
  XAxis: ({ tick }: { tick?: { fill?: string } }) => (
    <div data-testid="recharts-xaxis" data-tick-fill={tick?.fill ?? ''} />
  ),
  YAxis: ({ tick }: { tick?: { fill?: string } }) => (
    <div data-testid="recharts-yaxis" data-tick-fill={tick?.fill ?? ''} />
  ),
  CartesianGrid: () => <div data-testid="recharts-grid" />,
  Tooltip: ({ contentStyle }: { contentStyle?: { backgroundColor?: string } }) => (
    <div data-testid="recharts-tooltip" data-bg={contentStyle?.backgroundColor ?? ''} />
  ),
}));

const mockGet = vi.fn();
vi.mock('@api/data', () => ({
  axiosInstance: { get: (...args: unknown[]) => mockGet(...args) },
}));
vi.mock('@api/realtime', () => ({
  useSocket: vi.fn().mockReturnValue({ socket: null, status: 'disconnected' }),
}));

describe('Analytics when its calls fail', () => {
  beforeEach(() => {
    mockGet.mockReset().mockRejectedValue(
      Object.assign(new Error('Request failed with status code 500'), {
        response: { status: 500, data: { message: 'Operation failed' } },
      }),
    );
  });

  it('shows an error on each card instead of its empty state', async () => {
    renderWithProviders(<Analytics />);

    expect(
      await screen.findByText('Upcoming offboardings could not be loaded'),
    ).toBeInTheDocument();
    expect(screen.getByText('License forecast could not be loaded')).toBeInTheDocument();
    expect(screen.getByText('Seasonal patterns could not be loaded')).toBeInTheDocument();
    expect(screen.queryByText('No upcoming offboardings')).toBeNull();
    expect(screen.queryByText('No license data')).toBeNull();
    expect(screen.queryByText('No seasonal data yet')).toBeNull();
  });

  it('shows blast radius error in modal on 404/null, guards refresh=true to super-admin, and supports keyboard row open (P7-11, P7-12, P7-19)', async () => {
    const user = userEvent.setup();
    const row = {
      identityId: 'id-1',
      email: 'ada@corp.example',
      displayName: 'Ada Lovelace',
      endDate: '2026-12-20T00:00:00.000Z',
      daysRemaining: 10,
      blastRadius: {
        affectedSystems: ['entra-id'],
        entitlements: [],
        totalEntitlements: 1,
        riskLevel: 'high',
      },
      computedAt: '2026-12-01T00:00:00.000Z',
      stale: false,
    };
    mockGet.mockReset().mockImplementation(async (url: string) => {
      if (url.includes('/analytics/upcoming-offboardings/id-1')) {
        throw new Error('Not found');
      }
      if (url.includes('/analytics/upcoming-offboardings')) return { data: [row] };
      if (url.includes('/analytics/license-forecast')) return { data: [] };
      if (url.includes('/analytics/seasonal-patterns')) {
        return {
          data: [
            { month: 1, year: 2026, averageOnboardings: 5, peakOnboardings: 12, isAnomalous: true },
            { month: 2, year: 2026, averageOnboardings: 5, peakOnboardings: 4, isAnomalous: false },
          ],
        };
      }
      return { data: [] };
    });

    renderWithProviders(<Analytics />, {
      authValue: {
        ...mockAuthValue,
        user: {
          ...mockAuthValue.user,
          profile: { ...mockAuthValue.user.profile, roles: ['operator'] },
        },
      },
    });

    const cell = await screen.findByText('Ada Lovelace');
    expect(screen.getByTestId('recharts-bar')).toHaveAttribute('data-cursor', '');
    expect(screen.getAllByTestId('recharts-cell')).toHaveLength(2);
    expect(screen.getByTestId('recharts-tooltip').getAttribute('data-bg')).not.toBe('');

    const rowEl = (cell.closest('tr') ?? cell.closest('[tabindex]')) as HTMLElement;
    rowEl.focus();
    await user.keyboard('{Enter}');

    expect(await screen.findByText(/Blast radius detail could not be loaded/i)).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Close' }));
    mockGet.mockClear();

    // Non-super-admin refresh must not pass refresh=true
    const showSuccess = vi.spyOn(message, 'success');
    await user.click(screen.getByRole('button', { name: 'Refresh' }));
    await waitFor(() =>
      expect(mockGet).toHaveBeenCalledWith(
        expect.stringContaining('upcoming-offboardings?daysAhead=30'),
      ),
    );
    expect(mockGet).not.toHaveBeenCalledWith(expect.stringContaining('refresh=true'));
    await waitFor(() => expect(showSuccess).toHaveBeenCalledWith('Offboardings reloaded'));
    showSuccess.mockRestore();
  });
});
