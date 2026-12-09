/**
 * The card for access baselines a migration backfilled, on the HR movers tab: hidden while none
 * awaits the check, the check starts only after a confirmation that says it changes nothing, each
 * identity lists what its account holds beyond its profile with the granting policy, and a
 * decision posts the selected findings as removals (a finding with a note starts unselected).
 * Only a policy-admin, whom every route requires, asks for the overview and sees the card.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { renderWithProviders } from '../../../test/test-utils';
import { BaselineVerification } from '../BaselineVerification';
import { POLL_INTERVALS } from '../../../config/polling';
import type { IBaselineVerificationOverview } from '../../../interfaces';

let mockIsPolicyAdmin = true;
vi.mock('../../../auth/usePermission', () => ({
  usePermission: (role: string) => (role === 'policy-admin' ? mockIsPolicyAdmin : true),
}));

const mockGet = vi.fn();
const mockPost = vi.fn();
vi.mock('@api/data', () => ({
  axiosInstance: {
    get: (...args: unknown[]) => mockGet(...args),
    post: (...args: unknown[]) => mockPost(...args),
  },
}));

const ID = '64b7f0c2a1b2c3d4e5f60720';

const overview = (
  over: Partial<IBaselineVerificationOverview> = {},
): IBaselineVerificationOverview => ({
  unverified: 12,
  counts: { 'pending-review': 1, incomplete: 1, skipped: 2 },
  running: false,
  total: 2,
  items: [
    {
      identityId: ID,
      displayName: 'Ada Lovelace',
      email: 'ada@corp.example',
      status: 'pending-review',
      findings: [
        {
          system: 'entra',
          connector: 'entra',
          type: 'group',
          targetId: 'Sales Team',
          nativeId: 'g-sales',
          name: 'Sales Team',
          sourcePolicy: 'Sales access',
        },
        {
          system: 'okta',
          connector: 'okta',
          type: 'group',
          targetId: '00g-app',
          nativeId: '00g-app',
          name: 'App Users',
          sourcePolicy: 'App access',
          note: 'Okta lets only OKTA_GROUP members be removed through the API',
        },
        {
          system: 'entra',
          connector: 'entra',
          type: 'license',
          targetId: 'ENTERPRISEPACK',
          nativeId: 'ENTERPRISEPACK',
          sourcePolicy: 'Office',
        },
      ],
      unchecked: [],
      kept: [],
      checkedAt: '2026-12-01T09:00:00.000Z',
    },
    {
      identityId: '64b7f0c2a1b2c3d4e5f60721',
      displayName: 'Grace Hopper',
      status: 'incomplete',
      findings: [],
      unchecked: [{ system: 'ad', reason: 'ad: Invalid credentials (HTTP 401)' }],
      kept: [],
      checkedAt: '2026-12-01T09:01:00.000Z',
    },
  ],
  ...over,
});

function serve(data: unknown) {
  mockGet.mockResolvedValue({ data });
}

describe('BaselineVerification', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockIsPolicyAdmin = true;
    mockPost.mockResolvedValue({ data: { workflowId: 'wf-1' } });
  });

  it('shows nothing when no baseline awaits verification', async () => {
    /** Rendered, its overview answered and the answer rendered. */
    const settled = async (calls: number) => {
      await waitFor(() => expect(mockGet).toHaveBeenCalledTimes(calls));
      await act(async () => {
        await mockGet.mock.results[calls - 1].value;
      });
    };
    serve({ unverified: 0, counts: {}, running: false, items: [], total: 0 });
    const { container, unmount } = renderWithProviders(<BaselineVerification />);
    await settled(1);
    expect(container.querySelector('.ant-card')).toBeNull();
    expect(screen.queryByText(/access baseline/)).not.toBeInTheDocument();
    unmount();

    // An answer without those fields (an older API, a mock) counts as empty too
    serve({});
    const second = renderWithProviders(<BaselineVerification />);
    await settled(2);
    expect(second.container.querySelector('.ant-card')).toBeNull();
  });

  it('says how many baselines are unverified and that the check changes nothing', async () => {
    const user = userEvent.setup();
    serve(overview());
    renderWithProviders(<BaselineVerification />);

    expect(
      await screen.findByText(
        '12 identities have an access baseline that a migration recorded from the profile of that day and that no check has verified yet. The table shows what the last check found for each identity it read.',
      ),
    ).toBeInTheDocument();
    expect(screen.getByText(/Waiting for a decision: 1/)).toBeInTheDocument();
    expect(screen.getByText(/Could not be read: 1/)).toBeInTheDocument();
    expect(screen.getByText(/Not checked: 2/)).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /Check accounts/ }));
    const dialog = await screen.findByRole('dialog');
    expect(
      within(dialog).getByText(
        "Read the accounts of 12 identities in the target systems? The check lists access that an active policy grants to somebody and this person's profile does not. It changes nothing.",
      ),
    ).toBeInTheDocument();
  });

  it('says the accounts were not compared only while no check has recorded anything', async () => {
    serve(overview({ counts: {}, items: [], total: 0 }));
    renderWithProviders(<BaselineVerification />);

    expect(
      await screen.findByText(
        '12 identities have an access baseline that a migration recorded from the profile of that day. EuroID has not compared their accounts with it yet.',
      ),
    ).toBeInTheDocument();
  });

  it(
    'asks for confirmation before it starts the check and posts once',
    { timeout: 20_000 },
    async () => {
      const user = userEvent.setup();
      serve(overview());
      renderWithProviders(<BaselineVerification />);

      await user.click(await screen.findByRole('button', { name: /Check accounts/ }));
      expect(mockPost).not.toHaveBeenCalled();
      const dialog = await screen.findByRole('dialog');
      await user.click(within(dialog).getByRole('button', { name: 'Check accounts' }));

      await waitFor(() => expect(mockPost).toHaveBeenCalledTimes(1));
      expect(mockPost).toHaveBeenCalledWith(
        expect.stringMatching(/\/movers\/baseline-verification\/run$/),
        {},
      );
    },
  );

  it('says that could not be read keeps a baseline unverified, a policy naming it another way among the causes', async () => {
    serve(overview());
    renderWithProviders(<BaselineVerification />);

    expect(
      await screen.findByText(
        'Could not be read: a target system did not answer, or a policy names an entitlement in a way EuroID cannot compare with what the target answers (a directory role by its name, a license by anything other than its SKU part number, an AD group by anything other than its distinguished name, an Okta group by anything other than its group id). Such a baseline stays unverified; the row says why.',
      ),
    ).toBeInTheDocument();

    // Without such a record there is nothing to explain
    serve(overview({ counts: { 'pending-review': 1 }, items: [overview().items[0]] }));
    const other = renderWithProviders(<BaselineVerification />);
    await within(other.container).findByText('Ada Lovelace');
    expect(within(other.container).queryByText(/a target system did not answer/)).toBeNull();
  });

  it(
    'reloads the list while a removal runs, so a decided row does not stay Removing',
    { timeout: 20_000 },
    async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      try {
        const [ada, grace] = overview().items;
        serve(overview({ running: false, items: [{ ...ada, status: 'removing' }, grace] }));
        renderWithProviders(<BaselineVerification />);
        expect(await screen.findByText('Removing')).toBeInTheDocument();
        expect(mockGet).toHaveBeenCalledTimes(1);

        // The removal settled: the next load, one polling interval later, shows it
        serve(overview({ running: false, items: [grace] }));
        await act(async () => {
          await vi.advanceTimersByTimeAsync(POLL_INTERVALS.BASELINE_CHECK_MS);
        });
        await waitFor(() => expect(mockGet).toHaveBeenCalledTimes(2));
        await waitFor(() => expect(screen.queryByText('Ada Lovelace')).not.toBeInTheDocument());
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it('says when the list could not be loaded and loads it again on Retry', async () => {
    const user = userEvent.setup();
    mockGet.mockRejectedValueOnce({ response: { status: 500, data: { message: 'Mongo down' } } });
    mockGet.mockResolvedValue({ data: overview() });
    renderWithProviders(<BaselineVerification />);

    expect(
      await screen.findByText('The access baselines from the migration could not be loaded'),
    ).toBeInTheDocument();
    expect(screen.getByText('Mongo down')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Retry' }));

    expect(await screen.findByText('Ada Lovelace')).toBeInTheDocument();
    expect(mockGet).toHaveBeenCalledTimes(2);
  });

  it('disables the check while one runs and says so', async () => {
    serve(overview({ running: true }));
    renderWithProviders(<BaselineVerification />);

    expect(await screen.findByText(/The check is running/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Check accounts/ })).toBeDisabled();
  });

  it('lists what each account holds beyond its profile with the granting policy', async () => {
    serve(overview());
    renderWithProviders(<BaselineVerification />);

    const row = (await screen.findByText('Ada Lovelace')).closest('tr') as HTMLElement;
    expect(within(row).getByText(/Sales Team \(entra\)/)).toBeInTheDocument();
    expect(within(row).getByText(/from Sales access/)).toBeInTheDocument();
    expect(within(row).getByText(/ENTERPRISEPACK \(entra\)/)).toBeInTheDocument();
    expect(within(row).getByRole('button', { name: /Review/ })).toBeInTheDocument();
    const other = screen.getByText('Grace Hopper').closest('tr') as HTMLElement;
    expect(within(other).getByText('ad: Invalid credentials (HTTP 401)')).toBeInTheDocument();
    expect(within(other).queryByRole('button', { name: /Review/ })).not.toBeInTheDocument();
  });

  it(
    'posts the selected findings as removals and keeps the rest',
    { timeout: 20_000 },
    async () => {
      const user = userEvent.setup();
      serve(overview());
      renderWithProviders(<BaselineVerification />);

      await user.click(await screen.findByRole('button', { name: /Review/ }));
      const dialog = await screen.findByRole('dialog');
      // The license is selected by default; unticking it keeps it
      await user.click(within(dialog).getByRole('checkbox', { name: /ENTERPRISEPACK/ }));
      await user.type(within(dialog).getByLabelText('Decision comment'), 'Left Sales');
      await user.click(within(dialog).getByRole('button', { name: 'Remove 1, keep 2' }));

      await waitFor(() =>
        expect(mockPost).toHaveBeenCalledWith(
          expect.stringMatching(new RegExp(`/movers/baseline-verification/${ID}/decide$`)),
          {
            remove: [{ system: 'entra', type: 'group', nativeId: 'g-sales' }],
            // The check time of the list the decision was made on
            checkedAt: '2026-12-01T09:00:00.000Z',
            comment: 'Left Sales',
          },
        ),
      );
    },
  );

  it(
    'a decision on a list a later check replaced reloads the list and says to review again',
    { timeout: 20_000 },
    async () => {
      const user = userEvent.setup();
      const changed =
        'The findings of this identity changed since they were listed. Review them again.';
      serve(overview());
      mockPost.mockRejectedValue({ response: { status: 409, data: { message: changed } } });
      renderWithProviders(<BaselineVerification />);

      await user.click(await screen.findByRole('button', { name: /Review/ }));
      const dialog = await screen.findByRole('dialog');
      const loads = mockGet.mock.calls.length;
      await user.click(within(dialog).getByRole('button', { name: 'Remove 2, keep 1' }));

      expect(await screen.findByText(changed)).toBeInTheDocument();
      await waitFor(() => expect(mockGet.mock.calls.length).toBeGreaterThan(loads));
      await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    },
  );

  it('leaves a finding with a note unselected and shows the note', async () => {
    const user = userEvent.setup();
    serve(overview());
    renderWithProviders(<BaselineVerification />);

    await user.click(await screen.findByRole('button', { name: /Review/ }));
    const dialog = await screen.findByRole('dialog');

    expect(within(dialog).getByRole('checkbox', { name: /App Users/ })).not.toBeChecked();
    expect(within(dialog).getByRole('checkbox', { name: /Sales Team/ })).toBeChecked();
    expect(
      within(dialog).getByText('Okta lets only OKTA_GROUP members be removed through the API'),
    ).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: 'Remove 2, keep 1' })).toBeInTheDocument();
  });

  it('asks the API nothing and shows nothing for a user below policy-admin', async () => {
    // Every route requires policy-admin (403 for operator and viewer): no request, no card
    mockIsPolicyAdmin = false;
    serve(overview());
    const { container } = renderWithProviders(<BaselineVerification />);

    // Flush the effects a query would start from
    await act(async () => {});
    expect(mockGet).not.toHaveBeenCalled();
    expect(container.querySelector('.ant-card')).toBeNull();
    expect(screen.queryByText('Ada Lovelace')).not.toBeInTheDocument();
  });
});
