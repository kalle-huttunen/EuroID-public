/**
 * "Access of the linked admin accounts" on the Access tab: EuroID reads the admin accounts in
 * the target systems only when an operator asks, then shows per admin account what the policies
 * grant and what it holds, each row's status, what could not be read and why, and the grants of
 * a tier the person has no admin account for. [Read again] waits for the server's next read.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { renderWithProviders } from '../../../../test/test-utils';
import { API_BASE } from '@api/constants';
import { LinkedAdminAccessPanel } from '../LinkedAdminAccessPanel';
import type { ILinkedAdminAccessOverview } from '../../../../interfaces/linked-admin-access.interface';

const mockGet = vi.fn();
vi.mock('@api/data', () => ({
  axiosInstance: { get: (...args: unknown[]) => mockGet(...args), post: vi.fn() },
}));

const ID = '64b7f0c2a1b2c3d4e5f60720';
const ADMIN = '64b7f0c2a1b2c3d4e5f60721';

const overview = (over: Partial<ILinkedAdminAccessOverview> = {}): ILinkedAdminAccessOverview => ({
  identityId: ID,
  readAt: '2026-12-02T10:00:00.000Z',
  nextReadAt: new Date(Date.now() + 60_000).toISOString(),
  accounts: [
    {
      adminIdentityId: ADMIN,
      adminTier: 'TIER_1',
      systems: [
        { system: 'entra-id', outcome: 'read' },
        { system: 'okta', outcome: 'unreadable', reason: 'Okta did not answer within 15 seconds.' },
      ],
      rows: [
        {
          system: 'entra-id',
          kind: 'group',
          name: 'Finance Admins',
          status: 'held',
          grantedBy: ['Finance access'],
          removable: true,
        },
        {
          system: 'entra-id',
          kind: 'group',
          name: 'Hand Made Admins',
          status: 'held',
          grantedBy: [],
          removable: true,
        },
        {
          system: 'entra-id',
          kind: 'group',
          name: 'Payables Admins',
          status: 'not-held',
          grantedBy: ['Finance access'],
          removable: false,
        },
        {
          system: 'okta',
          kind: 'group',
          name: 'Okta Admins',
          status: 'unreadable',
          grantedBy: ['Finance access'],
          removable: false,
        },
        {
          system: 'ad',
          kind: 'group',
          name: 'Domain Admins',
          status: 'no-account',
          grantedBy: ['Finance access'],
          removable: false,
        },
      ],
    },
  ],
  withoutAccount: [
    {
      adminTier: 'TIER_0',
      granted: [
        {
          system: 'entra-id',
          kind: 'directory-role',
          name: 'Global Administrator',
          grantedBy: ['Engineering access'],
        },
      ],
    },
  ],
  ...over,
});

async function read(data = overview()) {
  mockGet.mockResolvedValue({ data });
  const user = userEvent.setup();
  renderWithProviders(<LinkedAdminAccessPanel identityId={ID} />);
  await user.click(screen.getByRole('button', { name: 'Read admin accounts' }));
  await screen.findByText('TIER_1 admin account');
  return user;
}

beforeEach(() => mockGet.mockReset());

describe('LinkedAdminAccessPanel', () => {
  it('asks the API nothing until the button is pressed', async () => {
    mockGet.mockResolvedValue({ data: overview() });
    const user = userEvent.setup();
    renderWithProviders(<LinkedAdminAccessPanel identityId={ID} />);

    expect(screen.getByText('Access of the linked admin accounts')).toBeInTheDocument();
    expect(
      screen.getByText('EuroID reads the admin accounts in the target systems when you ask.'),
    ).toBeInTheDocument();
    expect(mockGet).not.toHaveBeenCalled();

    await user.click(screen.getByRole('button', { name: 'Read admin accounts' }));
    await screen.findByText('TIER_1 admin account');
    expect(mockGet).toHaveBeenCalledTimes(1);
    expect(mockGet).toHaveBeenCalledWith(`${API_BASE}/identity/${ID}/access/admin-accounts`);
  });

  it('shows per admin account what the policies grant and what the account holds, with the status', async () => {
    await read();

    const row = (name: string) => screen.getByText(name).closest('tr')!;
    expect(within(row('Finance Admins')).getByText('Held')).toBeInTheDocument();
    expect(within(row('Finance Admins')).getByText('Finance access')).toBeInTheDocument();
    expect(within(row('Payables Admins')).getByText('Not held')).toBeInTheDocument();
    expect(within(row('Okta Admins')).getByText('Could not be read')).toBeInTheDocument();
    expect(within(row('Domain Admins')).getByText('No account')).toBeInTheDocument();
    expect(screen.getByText(ADMIN)).toBeInTheDocument();
  });

  it('marks held access no policy grants', async () => {
    await read();

    const handMade = screen.getByText('Hand Made Admins').closest('tr')!;
    expect(within(handMade).getByText('No policy grants it')).toBeInTheDocument();
    const granted = screen.getByText('Finance Admins').closest('tr')!;
    expect(within(granted).queryByText('No policy grants it')).toBeNull();
  });

  it('names a system that could not be read and why', async () => {
    await read();

    expect(screen.getByText(/okta: Okta did not answer within 15 seconds\./)).toBeInTheDocument();
  });

  it('says when a tier the policies grant has no admin account', async () => {
    await read();

    expect(
      screen.getByText(
        'The policies grant 1 TIER_0 entitlements, and the person has no TIER_0 admin account.',
      ),
    ).toBeInTheDocument();
  });

  it('keeps [Read again] disabled until nextReadAt', async () => {
    await read();

    expect(screen.getByText(/^Read from the target systems at /)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Read again' })).toBeDisabled();
  });

  it('enables [Read again] once nextReadAt has passed', async () => {
    await read(overview({ nextReadAt: new Date(Date.now() - 1000).toISOString() }));

    expect(screen.getByRole('button', { name: 'Read again' })).toBeEnabled();
  });
});
