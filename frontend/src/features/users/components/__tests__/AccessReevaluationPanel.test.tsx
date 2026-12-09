/**
 * "Re-evaluate access": the preview comes first and is read-only (a GET, nothing posted), shows
 * what changed since access was last applied and the entitlements to add and remove; only an
 * operator can confirm, which posts the re-evaluation once.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fireEvent, screen, waitFor } from '@testing-library/react';
import { renderWithProviders } from '../../../../test/test-utils';
import { AccessReevaluationPanel } from '../AccessReevaluationPanel';
import { usePermission } from '../../../../auth/usePermission';
import type { IAccessPreview } from '../../../../interfaces';
import { API_BASE } from '@api/constants';

const mockGet = vi.fn();
const mockPost = vi.fn();
vi.mock('@api/data', () => ({
  axiosInstance: {
    get: (...args: unknown[]) => mockGet(...args),
    post: (...args: unknown[]) => mockPost(...args),
  },
}));
vi.mock('../../../../auth/usePermission', () => ({ usePermission: vi.fn() }));

const ID = '64b7f0c2a1b2c3d4e5f60720';

const preview = (over: Partial<IAccessPreview> = {}): IAccessPreview => ({
  identityId: ID,
  baselineRecordedAt: '2026-11-01T08:00:00.000Z',
  changes: [{ field: 'departmentName', before: 'Sales', after: 'Engineering' }],
  toAdd: [
    { type: 'group', target: 'entra-id', targetId: 'g-eng', appliedByMover: true },
    { type: 'group', target: 'okta', targetId: 'okta-eng', appliedByMover: false },
  ],
  toRemove: [{ type: 'group', target: 'entra-id', targetId: 'g-sales', appliedByMover: true }],
  provisionedTargets: ['entra-id', 'okta'],
  canReevaluate: true,
  ...over,
});

/** The button that opens the preview (before the modal adds its own). */
const trigger = () => screen.getByRole('button', { name: /re-evaluate access/i });

async function openPreview(data: IAccessPreview) {
  mockGet.mockResolvedValue({ data });
  renderWithProviders(<AccessReevaluationPanel identityId={ID} />);
  fireEvent.click(trigger());
  await screen.findByText('Would add');
}

function modalOk(): HTMLButtonElement {
  const buttons = screen.getAllByRole('button', { name: /re-evaluate access/i });
  return buttons[buttons.length - 1] as HTMLButtonElement;
}

describe('AccessReevaluationPanel', () => {
  beforeEach(() => {
    mockGet.mockReset();
    mockPost.mockReset();
    vi.mocked(usePermission).mockReturnValue(true);
  });

  it('loads nothing until opened, then shows the preview without posting anything', async () => {
    mockGet.mockResolvedValue({ data: preview() });
    renderWithProviders(<AccessReevaluationPanel identityId={ID} />);
    expect(mockGet).not.toHaveBeenCalled();

    fireEvent.click(trigger());
    await screen.findByText('Would add');

    expect(mockGet).toHaveBeenCalledWith(`${API_BASE}/identity/${ID}/access/preview`);
    expect(screen.getByText('departmentName')).toBeInTheDocument();
    expect(screen.getByText(/Sales → Engineering/)).toBeInTheDocument();
    expect(screen.getByText('Would remove')).toBeInTheDocument();
    expect(screen.getByText(/Not applied: okta-eng \(okta\)/)).toBeInTheDocument();
    expect(mockPost).not.toHaveBeenCalled();
  });

  it('an operator confirms and the re-evaluation is posted once', async () => {
    await openPreview(preview());
    mockPost.mockResolvedValue({ data: { workflowId: 'wf-1', changedFields: ['departmentName'] } });

    fireEvent.click(modalOk());

    await waitFor(() => expect(mockPost).toHaveBeenCalledTimes(1));
    expect(mockPost).toHaveBeenCalledWith(`${API_BASE}/identity/${ID}/access/re-evaluate`, {});
  });

  it('a viewer sees the preview but cannot confirm', async () => {
    vi.mocked(usePermission).mockReturnValue(false);
    await openPreview(preview());

    expect(modalOk()).toBeDisabled();
    expect(screen.getByText(/requires the operator role/)).toBeInTheDocument();
  });

  it('without a baseline it says why and cannot confirm', async () => {
    mockGet.mockResolvedValue({
      data: preview({
        baselineRecordedAt: null,
        changes: [],
        toAdd: [],
        toRemove: [],
        canReevaluate: false,
        blockedReason: 'EuroID has no record of the attributes ... cannot tell what to remove.',
      }),
    });
    renderWithProviders(<AccessReevaluationPanel identityId={ID} />);
    fireEvent.click(trigger());

    expect(await screen.findByText(/cannot tell what to remove/)).toBeInTheDocument();
    expect(modalOk()).toBeDisabled();
  });

  const RECORDED = '2026-11-29T00:00:00.000Z';
  const CHECKED = '2026-12-01T09:00:00.000Z';
  const backfilled = (baselineVerification?: IAccessPreview['baselineVerification']) =>
    preview({
      baselineRecordedAt: RECORDED,
      baselineBackfilledAt: RECORDED,
      ...(baselineVerification ? { baselineVerification } : {}),
      changes: [],
      toAdd: [],
      toRemove: [],
    });
  const migrated = () =>
    `This identity's access baseline was recorded by a migration on ${new Date(RECORDED).toLocaleString()}, from the profile of that day.`;

  it('says that a backfilled baseline has not been checked and does not claim access was applied on its date', async () => {
    mockGet.mockResolvedValue({ data: backfilled() });
    renderWithProviders(<AccessReevaluationPanel identityId={ID} />);
    fireEvent.click(trigger());

    const date = new Date(RECORDED).toLocaleString();
    expect(
      await screen.findByText(
        `${migrated()} Its account has not been checked against it yet, so access from before that day may remain. A policy-admin checks it under Joiners, movers and leavers, HR movers.`,
      ),
    ).toBeInTheDocument();
    expect(
      screen.getByText(`The profile equals the baseline recorded on ${date}.`, { exact: false }),
    ).toBeInTheDocument();
    expect(screen.queryByText(/since access was last applied/)).not.toBeInTheDocument();
  });

  // After a check, the alert says what the check found, never that it has not run
  it.each([
    [
      'pending-review',
      2,
      () =>
        `${migrated()} The check of ${new Date(CHECKED).toLocaleString()} found access beyond the profile: 2 entitlements await a decision of a policy-admin under Joiners, movers and leavers, HR movers.`,
    ],
    [
      'incomplete',
      0,
      () =>
        `${migrated()} The check of ${new Date(CHECKED).toLocaleString()} could not read every system or entitlement, so access from before that day may remain there. A policy-admin sees why under Joiners, movers and leavers, HR movers.`,
    ],
    [
      'skipped',
      0,
      () =>
        `${migrated()} The check leaves this identity out: it does not check service and admin accounts, identities whose status takes their access away, or anyone while the tenant has no active policy.`,
    ],
    [
      'removing',
      1,
      () =>
        `${migrated()} After the check of ${new Date(CHECKED).toLocaleString()} a policy-admin decided what to remove from the account; the removal is running.`,
    ],
  ] as const)(
    'says what is true for a backfilled baseline whose check is %s',
    async (status, findings, text) => {
      mockGet.mockResolvedValue({
        data: backfilled({ status, findings, checkedAt: CHECKED }),
      });
      renderWithProviders(<AccessReevaluationPanel identityId={ID} />);
      fireEvent.click(trigger());

      expect(await screen.findByText(text())).toBeInTheDocument();
      expect(screen.queryByText(/has not been checked/)).not.toBeInTheDocument();
    },
  );

  /** A move out of a department whose policy gave the TIER_0 admin account a role. */
  const privileged = (): IAccessPreview['privileged'] => [
    {
      adminTier: 'TIER_0',
      adminIdentityId: 'adm-0',
      toRemove: [
        { type: 'role', target: 'entra-id', targetId: 'role-global-admin', appliedByMover: true },
      ],
      notGranted: [],
      unjustified: true,
    },
    {
      adminTier: 'TIER_1',
      toRemove: [],
      notGranted: [
        { type: 'group', target: 'ad', targetId: 'ad-eng-admins', appliedByMover: true },
      ],
      unjustified: false,
    },
  ];

  it('shows what a re-evaluation would remove from a linked admin account and what it would not grant', async () => {
    mockGet.mockResolvedValue({ data: preview({ privileged: privileged() }) });
    renderWithProviders(<AccessReevaluationPanel identityId={ID} />);
    fireEvent.click(trigger());

    expect(await screen.findByText('Linked admin accounts')).toBeInTheDocument();
    expect(screen.getByText('Would remove from the TIER_0 admin account')).toBeInTheDocument();
    expect(screen.getByText(/role-global-admin/)).toBeInTheDocument();
    expect(screen.getByText('Justified now, not granted (TIER_1)')).toBeInTheDocument();
    expect(screen.getByText(/ad-eng-admins/)).toBeInTheDocument();
    expect(
      screen.getByText(
        'After this the policies grant the TIER_0 admin account nothing. It is left in place.',
      ),
    ).toBeInTheDocument();
    expect(mockPost).not.toHaveBeenCalled();
  });

  it('says that it grants no privileged access', async () => {
    mockGet.mockResolvedValue({ data: preview({ privileged: privileged() }) });
    renderWithProviders(<AccessReevaluationPanel identityId={ID} />);
    fireEvent.click(trigger());

    expect(await screen.findByText('Privileged access')).toBeInTheDocument();
    expect(
      screen.getByText(/It grants no privileged access and creates no admin account/),
    ).toBeInTheDocument();
  });

  // The modal is the dry run of the run: what reaches no connector is not a removal
  it('shows a planned privileged removal that reaches no connector as not removed, with the reason, and keeps the confirmation plain', async () => {
    mockGet.mockResolvedValue({
      data: preview({
        toAdd: [],
        toRemove: [],
        privileged: [
          {
            adminTier: 'TIER_1',
            adminIdentityId: 'adm-1',
            toRemove: [],
            notRemoved: [
              {
                system: 'okta',
                outcome: 'no-account',
                reason: 'The admin account is not provisioned to this system.',
                entitlements: [
                  { type: 'group', target: 'okta', targetId: 'okta-admins', appliedByMover: true },
                ],
              },
            ],
            notGranted: [],
            unjustified: false,
          },
        ],
      }),
    });
    renderWithProviders(<AccessReevaluationPanel identityId={ID} />);
    fireEvent.click(trigger());

    expect(
      await screen.findByText(
        'Not removed in okta: The admin account is not provisioned to this system.',
      ),
    ).toBeInTheDocument();
    expect(screen.getByText(/okta-admins/).closest('.ant-tag')).not.toHaveClass('ant-tag-red');
    expect(
      screen.queryByText('Would remove from the TIER_1 admin account'),
    ).not.toBeInTheDocument();
    expect(modalOk()).not.toHaveClass('ant-btn-dangerous');
  });

  it('marks the confirmation as dangerous when only privileged access is removed', async () => {
    mockGet.mockResolvedValue({
      data: preview({ toAdd: [], toRemove: [], privileged: privileged() }),
    });
    renderWithProviders(<AccessReevaluationPanel identityId={ID} />);
    fireEvent.click(trigger());
    await screen.findByText('Linked admin accounts');

    expect(modalOk()).toHaveClass('ant-btn-dangerous');
    expect(
      screen.queryByText('The policies give the same entitlements: no access would change.'),
    ).not.toBeInTheDocument();
  });
});
