import { describe, it, expect, vi, beforeEach } from 'vitest';
import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { renderWithProviders, mockAuthValue } from '../../../test/test-utils';
import { TopBar } from '../TopBar';

vi.mock('antd', async (importOriginal) => {
  const actual = await importOriginal<typeof import('antd')>();
  return {
    ...actual,
    Grid: {
      ...actual.Grid,
      useBreakpoint: () => ({ md: true, lg: true }),
    },
  };
});

vi.mock('../NotificationCenter', () => ({
  NotificationCenter: () => <div data-testid="notifications" />,
}));
vi.mock('../ConnectionStatus', () => ({
  ConnectionStatus: () => <div data-testid="conn-status" />,
}));
vi.mock('@api/data', () => ({
  axiosInstance: { get: vi.fn().mockResolvedValue({ data: { tenants: [] } }) },
}));

describe('TopBar', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('displays all assigned roles instead of only the first role', async () => {
    const user = userEvent.setup();
    const multiRoleAuth = {
      ...mockAuthValue,
      user: {
        ...mockAuthValue.user,
        profile: {
          ...mockAuthValue.user.profile,
          roles: ['operator', 'policy-admin'],
        },
      },
    };

    renderWithProviders(<TopBar />, { authValue: multiRoleAuth });
    await user.click(screen.getByRole('button', { name: /Account menu/i }));

    expect(await screen.findByText(/Role: operator, policy-admin/)).toBeInTheDocument();
  });
});
