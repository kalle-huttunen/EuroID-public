import { describe, it, expect, vi, beforeEach } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderWithProviders } from '../../../test/test-utils';
import { LeaversPage } from '../LeaversPage';
import type { ILeaverBatch } from '../../../interfaces';

// Dev builds (VITE_AUTH_DISABLED) grant every role; the role tests set it explicitly.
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
    put: vi.fn(),
  },
}));

const pendingBatch: ILeaverBatch = {
  id: 'batch-1',
  sourceName: 'csv-hr',
  status: 'pending',
  identityCount: 2,
  allowance: 1,
  activeIdentityCount: 30,
  reasonCounts: { 'missing-from-source': 1, terminated: 1 },
  createdAt: new Date().toISOString(),
  items: [
    {
      leaverEventId: 'le-1',
      identityId: 'id-1',
      displayName: 'Ada Lovelace',
      email: 'ada@corp.example',
      reason: 'missing-from-source',
      effectiveDate: '2026-11-01T00:00:00.000Z',
      status: 'pending-approval',
    },
    {
      leaverEventId: 'le-2',
      identityId: 'id-2',
      displayName: 'Grace Hopper',
      reason: 'terminated',
      status: 'pending-approval',
    },
  ],
};

const decidedBatch: ILeaverBatch = {
  ...pendingBatch,
  id: 'batch-0',
  status: 'rejected',
  decidedBy: 'admin@corp.example',
  decidedAt: '2026-11-20T10:00:00.000Z',
  comment: 'Broken export',
  items: pendingBatch.items.map((i) => ({ ...i, status: 'rejected' as const })),
};

/**
 * The approve answer as the backend gives it: the batch approved and its members queued, before
 * any offboarding starts (they start right after the answer); `closed` members were back in the
 * feed at approval.
 */
const approvedAnswer = (closed: string[] = []): ILeaverBatch => ({
  ...pendingBatch,
  status: 'approved',
  decidedBy: 'admin@corp.example',
  items: pendingBatch.items.map((i) =>
    closed.includes(i.identityId)
      ? {
          ...i,
          status: 'superseded' as const,
          closeReason: 'Back in the HR feed when the batch was approved',
        }
      : { ...i, status: 'queued' as const },
  ),
});

/** `impact`: the answer of GET /identity/:id/offboard-impact (what offboarding removes). */
function serve(batches: ILeaverBatch[], impact?: () => Promise<unknown>) {
  mockGet.mockImplementation((url: string, config?: { params?: { status?: string } }) => {
    if (impact && url.endsWith('/offboard-impact')) return impact();
    if (url.endsWith('/leavers/batches')) {
      const status = config?.params?.status;
      return Promise.resolve({
        data: status ? batches.filter((b) => b.status === status) : batches,
      });
    }
    return Promise.resolve({ data: {} });
  });
}

describe('LeaversPage', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockIsPolicyAdmin = true;
    mockPost.mockResolvedValue({ data: approvedAnswer() });
  });

  it('lists a pending batch with each identity, its reason and the limit it exceeded', async () => {
    serve([pendingBatch, decidedBatch]);
    renderWithProviders(<LeaversPage />);

    expect(await screen.findByText('Ada Lovelace')).toBeInTheDocument();
    expect(screen.getByText('Grace Hopper')).toBeInTheDocument();
    expect(screen.getByText('ada@corp.example')).toBeInTheDocument();
    expect(screen.getByText('Missing from feed: 1')).toBeInTheDocument();
    expect(screen.getByText('Terminated in HR: 1')).toBeInTheDocument();
    expect(
      screen.getByText(/could start at most 1 offboarding \(30 active identities\), so it started/),
    ).toBeInTheDocument();
    expect(mockGet).toHaveBeenCalledWith(expect.stringMatching(/\/leavers\/batches$/), {
      params: { status: 'pending' },
    });
  });

  it('approves only after confirming, with the comment', { timeout: 20_000 }, async () => {
    const user = userEvent.setup();
    serve([pendingBatch]);
    renderWithProviders(<LeaversPage />);

    await user.click(await screen.findByRole('button', { name: /Approve and offboard/ }));
    expect(mockPost).not.toHaveBeenCalled();
    const dialog = await screen.findByRole('dialog');
    expect(
      within(dialog).getByText(/starts the offboarding workflow for 2 identities/),
    ).toBeInTheDocument();
    await user.type(within(dialog).getByLabelText('Decision comment'), 'HR confirmed');
    await user.click(within(dialog).getByRole('button', { name: 'Offboard 2 identities' }));

    await waitFor(() =>
      expect(mockPost).toHaveBeenCalledWith(
        expect.stringMatching(/\/leavers\/batches\/batch-1\/approve$/),
        { comment: 'HR confirmed' },
      ),
    );
  });

  it(
    'says the offboardings are starting: the approval answers before they start',
    { timeout: 20_000 },
    async () => {
      const user = userEvent.setup();
      serve([pendingBatch]);
      renderWithProviders(<LeaversPage />);

      await user.click(await screen.findByRole('button', { name: /Approve and offboard/ }));
      const dialog = await screen.findByRole('dialog');
      await user.click(within(dialog).getByRole('button', { name: 'Offboard 2 identities' }));

      const toast = await screen.findByText(
        'Starting 2 offboardings. The batch history shows each one as it starts, or why it does not.',
      );
      expect(toast.closest('.ant-message-success')).not.toBeNull();
    },
  );

  it(
    'warns with the reason when a member was not started at approval',
    { timeout: 20_000 },
    async () => {
      const user = userEvent.setup();
      serve([pendingBatch]);
      mockPost.mockResolvedValueOnce({ data: approvedAnswer(['id-1']) });
      renderWithProviders(<LeaversPage />);

      await user.click(await screen.findByRole('button', { name: /Approve and offboard/ }));
      const dialog = await screen.findByRole('dialog');
      await user.click(within(dialog).getByRole('button', { name: 'Offboard 2 identities' }));

      const toast = await screen.findByText(
        'Starting 1 of 2 offboardings. Not started: 1. Reason: Back in the HR feed when the ' +
          'batch was approved. The batch history shows each one.',
      );
      expect(toast.closest('.ant-message-warning')).not.toBeNull();
    },
  );

  it('rejects after confirming; cancelling sends nothing', { timeout: 20_000 }, async () => {
    const user = userEvent.setup();
    serve([pendingBatch]);
    renderWithProviders(<LeaversPage />);

    await user.click(await screen.findByRole('button', { name: /Reject/ }));
    await user.click(
      within(await screen.findByRole('dialog')).getByRole('button', { name: /Cancel/ }),
    );
    expect(mockPost).not.toHaveBeenCalled();

    await user.click(screen.getByRole('button', { name: /Reject/ }));
    const dialog = await screen.findByRole('dialog');
    await user.click(within(dialog).getByRole('button', { name: 'Reject batch' }));
    await waitFor(() =>
      expect(mockPost).toHaveBeenCalledWith(
        expect.stringMatching(/\/leavers\/batches\/batch-1\/reject$/),
        {},
      ),
    );
  });

  it('offers no decision to a role below policy-admin', async () => {
    mockIsPolicyAdmin = false;
    serve([pendingBatch]);
    renderWithProviders(<LeaversPage />);

    expect(await screen.findByText('Ada Lovelace')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Approve and offboard/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Reject/ })).not.toBeInTheDocument();
  });

  it('says so when nothing waits', async () => {
    serve([]);
    renderWithProviders(<LeaversPage />);
    expect(await screen.findByText('No leaver batches waiting')).toBeInTheDocument();
  });

  it('shows decided batches with the decision, actor and comment', async () => {
    const user = userEvent.setup();
    serve([decidedBatch]);
    renderWithProviders(<LeaversPage />);

    await user.click(await screen.findByRole('tab', { name: 'Decided' }));
    expect(await screen.findByText('admin@corp.example')).toBeInTheDocument();
    expect(screen.getByText('Broken export')).toBeInTheDocument();
    expect(screen.getAllByText('Rejected').length).toBeGreaterThan(0);
  });

  it('fits decided batches to the page width instead of growing with the comment', async () => {
    // 2.0co: the table was sized to its content, so at 1440 px it scrolled sideways.
    const user = userEvent.setup();
    serve([decidedBatch]);
    renderWithProviders(<LeaversPage />);

    await user.click(await screen.findByRole('tab', { name: 'Decided' }));
    const table = (await screen.findByText('admin@corp.example')).closest('table')!;
    expect(table.style.tableLayout).toBe('fixed');
    expect(table.style.width).not.toBe('max-content');

    await user.hover(screen.getByText('Broken export'));
    expect(await screen.findByRole('tooltip')).toHaveTextContent('Broken export');
  });

  it('lists every offboarding that left a target failed, leaver or deleted user', async () => {
    const user = userEvent.setup();
    serve([]);
    const fallback = mockGet.getMockImplementation()!;
    const failedGithub = {
      status: 'partial-failure',
      hubStatus: 'suspended',
      finishedAt: '2026-11-22T10:00:00.000Z',
      systems: [{ system: 'github', outcome: 'failed', reason: 'accepted invite' }],
    };
    mockGet.mockImplementation((url: string, config?: unknown) =>
      url.endsWith('/leavers/open-offboardings')
        ? Promise.resolve({
            data: [
              {
                workflowId: 't-tenant-a-offboard-id-9',
                identityId: 'id-9',
                displayName: 'Linus Torvalds',
                leaver: { leaverEventId: 'le-9', sourceName: 'csv-hr', reason: 'end-date' },
                offboarding: failedGithub,
              },
              {
                workflowId: 't-tenant-a-offboard-id-7',
                identityId: 'id-7',
                displayName: 'Margaret Hamilton',
                email: 'margaret@corp.example',
                offboarding: { ...failedGithub, systems: [{ system: 'okta', outcome: 'failed' }] },
              },
            ],
          })
        : fallback(url, config),
    );
    renderWithProviders(<LeaversPage />);

    await user.click(await screen.findByRole('tab', { name: /Failed offboardings/ }));
    expect(await screen.findByText('Linus Torvalds')).toBeInTheDocument();
    expect(screen.getByText('End date passed')).toBeInTheDocument();
    expect(screen.getByText('github: Failed')).toBeInTheDocument();
    const manual = screen.getByText('Margaret Hamilton').closest('tr') as HTMLElement;
    expect(within(manual).getByText('User deleted')).toBeInTheDocument();
    expect(within(manual).getByText('okta: Failed')).toBeInTheDocument();
  });

  it(
    'closes a failed target of a deleted user by its offboarding',
    { timeout: 20_000 },
    async () => {
      const user = userEvent.setup();
      serve([]);
      const fallback = mockGet.getMockImplementation()!;
      mockGet.mockImplementation((url: string, config?: unknown) =>
        url.endsWith('/leavers/open-offboardings')
          ? Promise.resolve({
              data: [
                {
                  workflowId: 't-tenant-a-offboard-id-7',
                  identityId: 'id-7',
                  displayName: 'Margaret Hamilton',
                  offboarding: {
                    status: 'partial-failure',
                    hubStatus: 'suspended',
                    finishedAt: '2026-11-22T10:00:00.000Z',
                    systems: [{ system: 'okta', outcome: 'failed', reason: 'rate limited' }],
                  },
                },
              ],
            })
          : fallback(url, config),
      );
      renderWithProviders(<LeaversPage />);

      await user.click(await screen.findByRole('tab', { name: /Failed offboardings/ }));
      await user.click(await screen.findByRole('button', { name: 'Mark okta removed manually' }));
      const dialog = await screen.findByRole('dialog');
      expect(within(dialog).getByText(/last failed target/)).toBeInTheDocument();
      await user.type(within(dialog).getByLabelText('Removal note'), 'Deactivated in Okta');
      await user.click(within(dialog).getByRole('button', { name: 'Record as removed manually' }));

      await waitFor(() =>
        expect(mockPost).toHaveBeenCalledWith(
          '/api/v1/leavers/offboardings/t-tenant-a-offboard-id-7/removed-manually',
          { system: 'okta', reason: 'Deactivated in Okta' },
        ),
      );
    },
  );

  describe('a deactivation by the identity provider', () => {
    const idpBatch: ILeaverBatch = {
      id: 'batch-idp',
      sourceName: 'scim-inbound',
      status: 'pending',
      identityCount: 1,
      allowance: 0,
      activeIdentityCount: 30,
      reasonCounts: { 'idp-deactivated': 1 },
      createdAt: new Date().toISOString(),
      items: [
        {
          leaverEventId: 'le-idp',
          identityId: 'id-9',
          displayName: 'Ida Idp',
          email: 'ida@corp.example',
          reason: 'idp-deactivated',
          effectiveDate: '2026-11-30T09:00:00.000Z',
          status: 'pending-approval',
        },
      ],
    };
    const impactCalls = () =>
      mockGet.mock.calls.filter(([url]) => String(url).includes('/offboard-impact'));

    it('shows an IdP deactivation as a batch of one that never starts on its own', async () => {
      serve([idpBatch]);
      renderWithProviders(<LeaversPage />);

      expect(await screen.findByText('Ida Idp')).toBeInTheDocument();
      expect(screen.getByText('Deactivated by IdP: 1')).toBeInTheDocument();
      expect(
        screen.getByText(/never starts offboarding on its own: approve to offboard the person/),
      ).toBeInTheDocument();
      expect(screen.queryByText(/could start at most/)).not.toBeInTheDocument();
    });

    it(
      'the approval dialog of an IdP batch says a reactivated person is skipped',
      { timeout: 20_000 },
      async () => {
        const user = userEvent.setup();
        serve([idpBatch], () =>
          Promise.resolve({ data: { affectedSystems: [], entitlements: [] } }),
        );
        renderWithProviders(<LeaversPage />);

        await user.click(await screen.findByRole('button', { name: /Approve and offboard/ }));
        const dialog = await screen.findByRole('dialog');
        expect(
          within(dialog).getByText(
            /offboarding workflow for Ida Idp.*If the identity provider has reactivated them since, they are skipped/,
          ),
        ).toBeInTheDocument();
        expect(within(dialog).queryByText(/back in the feed/)).not.toBeInTheDocument();
      },
    );

    it(
      'the approval dialog of an IdP batch lists the systems the offboarding removes access in, and cannot be confirmed before they have loaded',
      { timeout: 20_000 },
      async () => {
        const user = userEvent.setup();
        let answer: (value: unknown) => void = () => undefined;
        serve(
          [idpBatch],
          () =>
            new Promise((resolve) => {
              answer = resolve;
            }),
        );
        renderWithProviders(<LeaversPage />);

        await user.click(await screen.findByRole('button', { name: /Approve and offboard/ }));
        const dialog = await screen.findByRole('dialog');
        const confirm = within(dialog).getByRole('button', { name: 'Offboard 1 identity' });
        await waitFor(() => expect(impactCalls()).toHaveLength(1));
        expect(String(impactCalls()[0][0])).toMatch(/\/identity\/id-9\/offboard-impact$/);
        expect(confirm).toBeDisabled();

        answer({
          data: {
            affectedSystems: ['entra-id', 'okta'],
            entitlements: [
              { name: 'Finance-RO', system: 'entra-id', type: 'Group' },
              { name: 'Sales', system: 'okta', type: 'Group' },
            ],
          },
        });

        expect(
          await within(dialog).findByText('Offboarding removes their access in:'),
        ).toBeInTheDocument();
        expect(within(dialog).getByText('entra-id')).toBeInTheDocument();
        expect(within(dialog).getByText('okta')).toBeInTheDocument();
        expect(
          within(dialog).getByText('2 requested entitlements end with it.'),
        ).toBeInTheDocument();
        await waitFor(() => expect(confirm).toBeEnabled());
        await user.click(confirm);
        await waitFor(() =>
          expect(mockPost).toHaveBeenCalledWith(
            expect.stringMatching(/\/leavers\/batches\/batch-idp\/approve$/),
            expect.anything(),
          ),
        );
      },
    );

    it(
      'the approval dialog of an IdP batch names the admin accounts the offboarding offboards first',
      { timeout: 20_000 },
      async () => {
        const user = userEvent.setup();
        serve([idpBatch], () =>
          Promise.resolve({
            data: {
              affectedSystems: [],
              linkedAdmins: [{ identityId: 'adm-0', adminTier: 'TIER_0' }],
              entitlements: [],
            },
          }),
        );
        renderWithProviders(<LeaversPage />);

        await user.click(await screen.findByRole('button', { name: /Approve and offboard/ }));
        const dialog = await screen.findByRole('dialog');

        expect(
          await within(dialog).findByText(
            'Offboarding first offboards their linked admin accounts:',
          ),
        ).toBeInTheDocument();
        expect(within(dialog).getByText('TIER_0')).toBeInTheDocument();
        expect(within(dialog).getByText('adm-0')).toBeInTheDocument();
        // No system of the person's own is on record; the admin account still goes
        expect(
          within(dialog).getByText(
            /No connected system is on record for this person's own account/,
          ),
        ).toBeInTheDocument();
        expect(
          within(dialog).queryByText(/removes an Entra ID account only/),
        ).not.toBeInTheDocument();
        await waitFor(() =>
          expect(within(dialog).getByRole('button', { name: 'Offboard 1 identity' })).toBeEnabled(),
        );
      },
    );

    it(
      'an IdP batch cannot be approved while what its offboarding removes cannot be read',
      { timeout: 20_000 },
      async () => {
        const user = userEvent.setup();
        serve([idpBatch], () =>
          Promise.reject({ response: { status: 500, data: { message: 'Internal server error' } } }),
        );
        renderWithProviders(<LeaversPage />);

        await user.click(await screen.findByRole('button', { name: /Approve and offboard/ }));
        const dialog = await screen.findByRole('dialog');

        expect(
          await within(dialog).findByText('What the offboarding removes could not be read'),
        ).toBeInTheDocument();
        expect(within(dialog).getByRole('button', { name: 'Offboard 1 identity' })).toBeDisabled();
      },
    );

    it(
      'the error of the impact offers a retry that reads it again',
      { timeout: 20_000 },
      async () => {
        const user = userEvent.setup();
        let calls = 0;
        serve([idpBatch], () =>
          ++calls === 1
            ? Promise.reject({
                response: { status: 500, data: { message: 'Internal server error' } },
              })
            : Promise.resolve({
                data: { affectedSystems: ['okta'], linkedAdmins: [], entitlements: [] },
              }),
        );
        renderWithProviders(<LeaversPage />);

        await user.click(await screen.findByRole('button', { name: /Approve and offboard/ }));
        const dialog = await screen.findByRole('dialog');
        await within(dialog).findByText('What the offboarding removes could not be read');
        const confirm = within(dialog).getByRole('button', { name: 'Offboard 1 identity' });
        expect(confirm).toBeDisabled();

        await user.click(within(dialog).getByRole('button', { name: 'Retry' }));

        expect(await within(dialog).findByText('okta')).toBeInTheDocument();
        expect(impactCalls()).toHaveLength(2);
        await waitFor(() => expect(confirm).toBeEnabled());
      },
    );

    it(
      'a reopened approval dialog is confirmed only on the impact read for that opening',
      { timeout: 20_000 },
      async () => {
        const user = userEvent.setup();
        // The app's cache keeps an answer after the dialog closes (gcTime of the app's client);
        // the shared test client drops it at once, which would hide a stale answer
        const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
        const answers = [
          { affectedSystems: ['okta'], linkedAdmins: [], entitlements: [] },
          { affectedSystems: ['entra-id'], linkedAdmins: [], entitlements: [] },
        ];
        let answerSecond: () => void = () => undefined;
        let calls = 0;
        serve([idpBatch], () => {
          const data = answers[calls++];
          return calls === 1
            ? Promise.resolve({ data })
            : new Promise((resolve) => {
                answerSecond = () => resolve({ data });
              });
        });
        renderWithProviders(
          <QueryClientProvider client={client}>
            <LeaversPage />
          </QueryClientProvider>,
        );
        const approve = await screen.findByRole('button', { name: /Approve and offboard/ });

        await user.click(approve);
        let dialog = await screen.findByRole('dialog');
        expect(await within(dialog).findByText('okta')).toBeInTheDocument();
        await waitFor(() =>
          expect(within(dialog).getByRole('button', { name: 'Offboard 1 identity' })).toBeEnabled(),
        );
        await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
        await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());

        // Opened again: the answer of the first opening is neither shown nor confirmable
        await user.click(approve);
        dialog = await screen.findByRole('dialog');
        await waitFor(() => expect(impactCalls()).toHaveLength(2));
        expect(within(dialog).getByRole('button', { name: 'Offboard 1 identity' })).toBeDisabled();
        expect(within(dialog).queryByText('okta')).not.toBeInTheDocument();

        answerSecond();
        expect(await within(dialog).findByText('entra-id')).toBeInTheDocument();
        await waitFor(() =>
          expect(within(dialog).getByRole('button', { name: 'Offboard 1 identity' })).toBeEnabled(),
        );
      },
    );

    it("an HR batch's approval dialog asks for no impact", { timeout: 20_000 }, async () => {
      const user = userEvent.setup();
      serve([pendingBatch]);
      renderWithProviders(<LeaversPage />);

      await user.click(await screen.findByRole('button', { name: /Approve and offboard/ }));
      const dialog = await screen.findByRole('dialog');

      expect(within(dialog).getByRole('button', { name: 'Offboard 2 identities' })).toBeEnabled();
      expect(impactCalls()).toEqual([]);
    });
  });

  it('shows ErrorState in pending, history, and open offboardings views on API error (P2-20)', async () => {
    mockGet.mockRejectedValue(new Error('500 Leavers down'));
    const user = userEvent.setup();
    renderWithProviders(<LeaversPage />);

    expect(
      await screen.findByText(/Pending leaver batches could not be loaded/),
    ).toBeInTheDocument();
    expect(screen.queryByText('No leaver batches waiting')).toBeNull();

    await user.click(screen.getByRole('tab', { name: /Decided/ }));
    expect(await screen.findByText(/Leaver batch history could not be loaded/)).toBeInTheDocument();

    await user.click(screen.getByRole('tab', { name: /Failed offboardings/ }));
    expect(await screen.findByText(/Open offboardings could not be loaded/)).toBeInTheDocument();
    expect(screen.queryByText('No failed offboardings')).toBeNull();
  });
});
