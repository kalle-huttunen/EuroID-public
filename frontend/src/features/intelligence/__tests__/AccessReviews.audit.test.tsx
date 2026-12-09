/**
 * Regression tests for Package D Access Reviews frontend findings:
 * - P5-02: Create Campaign reactive Form.useWatch controls, no mount useForm warning, bounded modal body
 * - P5-05: Campaign Detail modal renders ErrorState when detail or items queries fail
 * - P5-07: Approve/Revoke buttons respect adminTier role requirements
 * - P5-08: Inline Approve locks while pending to prevent duplicate POSTs and refreshes campaigns
 * - P5-17: Create Campaign disables past dates and handles validation rejections cleanly
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { renderWithProviders, mockAuthValue } from '../../../test/test-utils';
import '../../../config/antd-react19';
import { AccessReviews } from '../AccessReviews';
import type { ReviewCampaign, ReviewItem } from '@api/intelligence-api';

const mockGet = vi.fn();
const mockPost = vi.fn();
vi.mock('@api/data', () => ({
  axiosInstance: {
    get: (...args: unknown[]) => mockGet(...args),
    post: (...args: unknown[]) => mockPost(...args),
  },
}));

const REVIEWER = mockAuthValue.user.profile.email;

const campaign: ReviewCampaign = {
  campaignId: 'camp-audit-1',
  name: 'Q4 Audit Certification',
  scope: { type: 'all' },
  status: 'ACTIVE',
  createdBy: REVIEWER,
  deadline: '2026-12-30T00:00:00.000Z',
  autoRevokeOnExpiry: false,
  stats: { totalItems: 2, approved: 0, revoked: 0, pending: 2, expired: 0 },
};

const tierItem = (itemId: string, adminTier: 'TIER_0' | 'TIER_1' | 'TIER_2'): ReviewItem => ({
  itemId,
  campaignId: campaign.campaignId,
  identityId: `id-${adminTier}`,
  identityName: `Admin ${adminTier}`,
  identityEmail: `${adminTier.toLowerCase()}@corp.example`,
  reviewerId: REVIEWER,
  entitlements: [
    {
      system: 'entra-id',
      type: 'admin-role',
      name: `Role-${adminTier}`,
      policyManaged: true,
      adminIdentityId: `adm-${adminTier}`,
      adminTier,
    },
  ],
  decision: 'pending',
});

const asRole = (role: string) => ({
  ...mockAuthValue,
  user: { ...mockAuthValue.user, profile: { ...mockAuthValue.user.profile, roles: [role] } },
});

beforeEach(() => {
  vi.clearAllMocks();
  mockGet.mockImplementation((url: string) => {
    if (url.includes('/items')) {
      return Promise.resolve({
        data: { data: [tierItem('item-t0', 'TIER_0'), tierItem('item-t1', 'TIER_1')], total: 2 },
      });
    }
    if (url.includes(`/campaigns/${campaign.campaignId}`)) {
      return Promise.resolve({ data: campaign });
    }
    if (url.includes('/campaigns')) {
      return Promise.resolve({ data: { data: [campaign], total: 1 } });
    }
    if (url.includes('/my-reviews')) {
      return Promise.resolve({
        data: { data: [tierItem('item-t0', 'TIER_0'), tierItem('item-t1', 'TIER_1')], total: 2 },
      });
    }
    return Promise.resolve({ data: { data: [], total: 0 } });
  });
});

describe('AccessReviews audit regressions', () => {
  it('mounts without unconnected useForm warnings and enables conditional campaign fields reactively (P5-02, P5-17)', async () => {
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const user = userEvent.setup();
      renderWithProviders(<AccessReviews />);

      await screen.findByText('Q4 Audit Certification');
      const formWarnings = consoleErrorSpy.mock.calls.filter((args) =>
        String(args[0]).includes('Instance created by `useForm` is not connected'),
      );
      expect(formWarnings).toHaveLength(0);

      await user.click(screen.getByRole('button', { name: /Create Campaign/ }));
      const dialog = await screen.findByRole('dialog');

      const modalBody = dialog.querySelector('.ant-modal-body') as HTMLElement | null;
      expect(modalBody?.style.maxHeight).toBe('75vh');
      expect(modalBody?.style.overflowY).toBe('auto');

      const frequencyCombo = within(dialog).getByRole('combobox', { name: 'Frequency' });
      expect(frequencyCombo).toBeDisabled();

      const escalateDaysInput = within(dialog).getByRole('spinbutton', {
        name: 'Days before escalation',
      });
      expect(escalateDaysInput).toBeDisabled();

      await user.click(within(dialog).getByRole('switch', { name: 'Recurring campaign' }));
      expect(frequencyCombo).not.toBeDisabled();

      await user.click(within(dialog).getByRole('switch', { name: 'Enable escalation' }));
      expect(escalateDaysInput).not.toBeDisabled();

      // Clicking OK with missing Name triggers form validation cleanly without throwing.
      await user.click(within(dialog).getByRole('button', { name: 'OK' }));
      expect(await within(dialog).findByText(/Please enter Name/i)).toBeInTheDocument();
      expect(mockPost).not.toHaveBeenCalled();
    } finally {
      consoleErrorSpy.mockRestore();
    }
  }, 20_000);

  it('renders ErrorState inside Campaign Detail modal when campaign detail fails (P5-05)', async () => {
    mockGet.mockImplementation((url: string) => {
      if (url.includes(`/campaigns/${campaign.campaignId}/items`)) {
        return Promise.resolve({ data: { data: [], total: 0 } });
      }
      if (url.includes(`/campaigns/${campaign.campaignId}`)) {
        return Promise.reject(
          Object.assign(new Error('Failed'), {
            response: { status: 500, data: { message: 'Campaign detail unavailable' } },
          }),
        );
      }
      if (url.includes('/campaigns')) {
        return Promise.resolve({ data: { data: [campaign], total: 1 } });
      }
      return Promise.resolve({ data: { data: [], total: 0 } });
    });

    const user = userEvent.setup();
    renderWithProviders(<AccessReviews />);
    const row = (await screen.findByText('Q4 Audit Certification')).closest('tr')!;
    await user.click(within(row).getByRole('button', { name: 'View' }));
    const dialog = await screen.findByRole('dialog');

    expect(await within(dialog).findByText('Campaign could not be loaded')).toBeInTheDocument();
    expect(within(dialog).getByText('Campaign detail unavailable')).toBeInTheDocument();
  });

  it('gates Approve/Revoke actions on adminTier role in Campaign Detail and My Reviews (P5-07)', async () => {
    const user = userEvent.setup();
    renderWithProviders(<AccessReviews />, { authValue: asRole('policy-admin') });

    const row = (await screen.findByText('Q4 Audit Certification')).closest('tr')!;
    await user.click(within(row).getByRole('button', { name: 'View' }));
    const dialog = await screen.findByRole('dialog');

    const t0Row = (await within(dialog).findByText('Admin TIER_0')).closest('tr')!;
    const t1Row = within(dialog).getByText('Admin TIER_1').closest('tr')!;
    expect(within(t0Row).queryByRole('button', { name: /Approve/ })).toBeNull();
    expect(within(t0Row).queryByRole('button', { name: /Revoke/ })).toBeNull();
    expect(within(t1Row).getByRole('button', { name: /Approve/ })).toBeInTheDocument();
    expect(within(t1Row).getByRole('button', { name: /Revoke/ })).toBeInTheDocument();

    await user.click(within(dialog).getByRole('button', { name: 'Close' }));
    await user.click(screen.getByRole('tab', { name: 'My Reviews' }));
    const myT0 = (await screen.findByText('Admin TIER_0')).closest('tr')!;
    const myT1 = screen.getByText('Admin TIER_1').closest('tr')!;
    expect(within(myT0).queryByRole('button', { name: /Approve/ })).toBeNull();
    expect(within(myT1).getByRole('button', { name: /Approve/ })).toBeInTheDocument();
  }, 20_000);

  it('locks inline Approve while pending and refreshes campaigns list on success (P5-08)', async () => {
    let resolvePost!: (val: unknown) => void;
    mockPost.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolvePost = resolve;
        }),
    );

    const user = userEvent.setup();
    renderWithProviders(<AccessReviews />);
    await screen.findByText('Q4 Audit Certification');
    const campaignCallsBefore = mockGet.mock.calls.filter(
      ([u]) => typeof u === 'string' && u.includes('/campaigns?'),
    ).length;

    await user.click(screen.getByRole('tab', { name: 'My Reviews' }));
    const row = (await screen.findByText('Admin TIER_1')).closest('tr')!;
    const approveBtn = within(row).getByRole('button', { name: /Approve/ });
    await user.click(approveBtn);
    await waitFor(() => expect(approveBtn).toBeDisabled());
    await user.click(approveBtn);

    expect(mockPost).toHaveBeenCalledTimes(1);
    resolvePost({ data: { ...tierItem('item-t1', 'TIER_1'), decision: 'approved' } });

    await waitFor(() => {
      const campaignCallsAfter = mockGet.mock.calls.filter(
        ([u]) => typeof u === 'string' && u.includes('/campaigns?'),
      ).length;
      expect(campaignCallsAfter).toBeGreaterThan(campaignCallsBefore);
    });
  });
});
