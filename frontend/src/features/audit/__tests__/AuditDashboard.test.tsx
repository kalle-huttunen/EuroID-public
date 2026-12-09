import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import dayjs from 'dayjs';
import { useAuditEvents, useAuditStats } from '@api/audit-api';
import { renderWithProviders } from '../../../test/test-utils';
import { AuditDashboard } from '../AuditDashboard';

vi.mock('@api/audit-api', () => ({
  useAuditEvents: vi.fn().mockReturnValue({
    data: { events: [], total: 0 },
    isLoading: false,
    isError: false,
    refetch: vi.fn(),
  }),
  useAuditStats: vi.fn().mockReturnValue({
    data: { totalEvents: 0, byAction: {}, bySeverity: {} },
    isLoading: false,
  }),
}));

// The Target system filter lists the registered connectors (GET /connectors/available).
vi.mock('@api/connectors-api', () => ({
  useAvailableConnectors: vi.fn().mockReturnValue({
    data: [
      { id: 'entra-id', name: 'Entra ID' },
      { id: 'okta', name: 'Okta' },
    ],
  }),
}));

vi.mock('@config/polling', () => ({
  POLL_INTERVALS: { AUDIT_LOG: 30000 },
}));

vi.mock('@shared/LiveBadge', () => ({
  LiveBadge: () => <span data-testid="live-badge">Live</span>,
}));

describe('AuditDashboard', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('shows empty state when no audit events', () => {
    renderWithProviders(<AuditDashboard />);
    const log = screen.getByRole('region', { name: 'Audit log' });
    expect(within(log).getByText('No audit events match your filters')).toBeInTheDocument();
    expect(
      within(log).getByText('Try adjusting your search criteria or date range'),
    ).toBeInTheDocument();
    // The file's first render loads the page and antd: it can take seconds on a loaded machine.
  }, 15_000);

  // The audit integrity page links a broken event's moment (its timestamp as both ends).
  it('starts filtered to the time window a link names, shown to the second', () => {
    const at = '2026-11-24T08:15:30.125Z';
    renderWithProviders(<AuditDashboard />, {
      initialRoute: `/audit?dateFrom=${encodeURIComponent(at)}&dateTo=${encodeURIComponent(at)}`,
    });

    expect(vi.mocked(useAuditEvents).mock.calls[0][0]).toEqual(
      expect.objectContaining({ dateFrom: at, dateTo: at, page: 1 }),
    );
    expect(screen.getAllByDisplayValue(dayjs(at).format('YYYY-MM-DD HH:mm:ss'))).toHaveLength(2);
  });

  // Clearing the range used to put null in the filter state and fail the page.
  it('drops the linked window when the range is cleared', () => {
    const at = '2026-11-24T08:15:30.125Z';
    renderWithProviders(<AuditDashboard />, {
      initialRoute: `/audit?dateFrom=${encodeURIComponent(at)}&dateTo=${encodeURIComponent(at)}`,
    });

    fireEvent.click(document.querySelector('.ant-picker-clear') as Element);

    const filter = vi.mocked(useAuditEvents).mock.calls.at(-1)?.[0];
    expect(filter?.dateFrom).toBeUndefined();
    expect(filter?.dateTo).toBeUndefined();
    expect(screen.getByRole('region', { name: 'Audit log' })).toBeInTheDocument();
  });

  it('starts unfiltered without a linked window', () => {
    renderWithProviders(<AuditDashboard />, { initialRoute: '/audit?dateFrom=not-a-time' });

    const filter = vi.mocked(useAuditEvents).mock.calls[0][0];
    expect(filter?.dateFrom).toBeUndefined();
    expect(filter?.dateTo).toBeUndefined();
  });

  // The options came from the events of the current page only, so a system that did not appear on
  // page 1 could not be chosen.
  it("offers every registered connector as a Target system, not only the page's systems", async () => {
    vi.mocked(useAuditEvents).mockReturnValue({
      data: {
        data: [
          {
            id: 'e1',
            action: 'PROVISIONING_EXECUTED',
            severity: 'info',
            timestamp: '2026-11-24T08:15:30.125Z',
            actor: 'Temporal Worker',
            resourceType: 'user',
            resourceId: 'id-1',
            resourceName: 'Ada',
            targetSystem: 'entra-id',
            description: 'Provisioned',
          },
        ],
        total: 1,
      },
      isLoading: false,
      isError: false,
      refetch: vi.fn(),
    } as unknown as ReturnType<typeof useAuditEvents>);
    renderWithProviders(<AuditDashboard />);

    const placeholder = Array.from(
      document.querySelectorAll('.ant-select-selection-placeholder'),
    ).find((el) => el.textContent === 'Target system') as HTMLElement;
    const select = placeholder.closest('.ant-select') as HTMLElement;
    fireEvent.mouseDown(select.querySelector('.ant-select-selector') as HTMLElement);

    await waitFor(() => {
      const options = Array.from(document.querySelectorAll('.ant-select-item-option')).map(
        (o) => o.textContent,
      );
      expect(options).toEqual(expect.arrayContaining(['Entra ID', 'Okta']));
    });
  });

  it("names a scheduled reconciliation's failed and skipped starts, and filters on them", async () => {
    vi.mocked(useAuditEvents).mockReturnValue({
      data: {
        data: [
          {
            id: 'e1',
            action: 'RECONCILIATION_SCHEDULED_RUN_FAILED',
            severity: 'error',
            timestamp: '2026-11-30T05:00:30.000Z',
            actor: 'system:reconciliation-schedule',
            resourceType: 'workflow',
            resourceId: 't-acme-daily-recon',
            resourceName: 'Daily Reconciliation',
            description: 'Scheduled daily reconciliation did not start (ServiceError): unavailable',
          },
        ],
        total: 1,
      },
      isLoading: false,
      isError: false,
      refetch: vi.fn(),
    } as unknown as ReturnType<typeof useAuditEvents>);
    renderWithProviders(<AuditDashboard />);

    const log = screen.getByRole('region', { name: 'Audit log' });
    expect(within(log).getByText('Scheduled reconciliation failed')).toBeInTheDocument();

    const placeholder = Array.from(
      document.querySelectorAll('.ant-select-selection-placeholder'),
    ).find((el) => el.textContent === 'Action') as HTMLElement;
    const select = placeholder.closest('.ant-select') as HTMLElement;
    fireEvent.mouseDown(select.querySelector('.ant-select-selector') as HTMLElement);
    // The list is virtual: narrow it to the two actions by typing
    fireEvent.change(select.querySelector('input') as HTMLInputElement, {
      target: { value: 'Scheduled' },
    });

    await waitFor(() => {
      const options = Array.from(document.querySelectorAll('.ant-select-item-option')).map(
        (o) => o.textContent,
      );
      expect(options).toEqual(
        expect.arrayContaining([
          'Scheduled reconciliation failed',
          'Scheduled reconciliation skipped',
        ]),
      );
    });
  });

  // A stored identity edit whose mover run could not start: the operator finds such edits by
  // their action and re-evaluates each identity (MoverService, MOVER_CHANGE_NOT_STARTED)
  it("names the mover's audit actions, and filters on a mover change that did not start", async () => {
    vi.mocked(useAuditEvents).mockReturnValue({
      data: {
        data: [
          {
            id: 'e1',
            action: 'MOVER_CHANGE_NOT_STARTED',
            severity: 'error',
            timestamp: '2026-11-30T09:00:00.000Z',
            actor: 'ops@acme.test',
            resourceType: 'workflow',
            resourceId: 't-acme-mover-id-1',
            resourceName: 'Mover: identity id-1',
            description: 'Mover change not started for identity id-1: departmentName (unavailable)',
          },
        ],
        total: 1,
      },
      isLoading: false,
      isError: false,
      refetch: vi.fn(),
    } as unknown as ReturnType<typeof useAuditEvents>);
    renderWithProviders(<AuditDashboard />);

    const log = screen.getByRole('region', { name: 'Audit log' });
    expect(within(log).getByText('Mover change not started')).toBeInTheDocument();

    const placeholder = Array.from(
      document.querySelectorAll('.ant-select-selection-placeholder'),
    ).find((el) => el.textContent === 'Action') as HTMLElement;
    const select = placeholder.closest('.ant-select') as HTMLElement;
    fireEvent.mouseDown(select.querySelector('.ant-select-selector') as HTMLElement);
    // The list is virtual: narrow it to the mover's actions by typing
    fireEvent.change(select.querySelector('input') as HTMLInputElement, {
      target: { value: 'Mover' },
    });

    await waitFor(() => {
      const options = Array.from(document.querySelectorAll('.ant-select-item-option')).map(
        (o) => o.textContent,
      );
      expect(options).toEqual(
        expect.arrayContaining([
          'Mover change not started',
          'Mover change queued',
          'Mover started',
          'Mover completed',
          'Mover failed',
        ]),
      );
    });
    const notStarted = Array.from(document.querySelectorAll('.ant-select-item-option')).find(
      (o) => o.textContent === 'Mover change not started',
    ) as HTMLElement;
    fireEvent.click(notStarted);

    await waitFor(() =>
      expect(vi.mocked(useAuditEvents)).toHaveBeenLastCalledWith(
        expect.objectContaining({ action: ['MOVER_CHANGE_NOT_STARTED'] }),
        expect.anything(),
      ),
    );
  });

  it('offers the privileged access actions in the Action filter', async () => {
    renderWithProviders(<AuditDashboard />);

    const placeholder = Array.from(
      document.querySelectorAll('.ant-select-selection-placeholder'),
    ).find((el) => el.textContent === 'Action') as HTMLElement;
    const select = placeholder.closest('.ant-select') as HTMLElement;
    fireEvent.mouseDown(select.querySelector('.ant-select-selector') as HTMLElement);
    // The list is virtual: narrow it to the privileged actions by typing
    fireEvent.change(select.querySelector('input') as HTMLInputElement, {
      target: { value: 'Privileged' },
    });

    await waitFor(() => {
      const options = Array.from(document.querySelectorAll('.ant-select-item-option')).map(
        (o) => o.textContent,
      );
      expect(options).toEqual(
        expect.arrayContaining([
          'Privileged access removed',
          'Privileged access not removed',
          'Privileged access not granted',
          'Privileged account not found',
        ]),
      );
    });
  });

  it('resets page to 1 when filters change and debounces search input (P7-04, P7-13)', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      vi.mocked(useAuditEvents).mockReturnValue({
        data: { data: [], total: 100 },
        isLoading: false,
        isError: false,
        refetch: vi.fn().mockResolvedValue({ isError: false }),
      } as unknown as ReturnType<typeof useAuditEvents>);

      renderWithProviders(<AuditDashboard />);

      // Move to page 2 first
      const nextBtn = document.querySelector('.ant-pagination-next button') as HTMLElement | null;
      if (nextBtn) {
        fireEvent.click(nextBtn);
        expect(vi.mocked(useAuditEvents).mock.calls.at(-1)?.[0]).toEqual(
          expect.objectContaining({ page: 2 }),
        );
      }

      const searchBox = screen.getByRole('searchbox', { name: 'Search audit events' });
      fireEvent.change(searchBox, { target: { value: 'ada' } });
      // Before debounce expires, query must still not send the intermediate term
      expect(vi.mocked(useAuditEvents).mock.calls.at(-1)?.[0]).not.toEqual(
        expect.objectContaining({ search: 'ada' }),
      );

      act(() => {
        vi.advanceTimersByTime(350);
      });
      expect(vi.mocked(useAuditEvents).mock.calls.at(-1)?.[0]).toEqual(
        expect.objectContaining({ search: 'ada', page: 1 }),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('renders labels for compliance/security actions and handles auditStats error (P7-04, P7-19)', () => {
    vi.mocked(useAuditStats).mockReturnValueOnce({
      data: undefined,
      isLoading: false,
      isError: true,
    } as unknown as ReturnType<typeof useAuditStats>);
    vi.mocked(useAuditEvents).mockReturnValueOnce({
      data: {
        data: [
          {
            id: 'e-gdpr',
            action: 'GDPR_ERASURE_EXECUTED',
            severity: 'warning',
            timestamp: '2026-12-01T10:00:00.000Z',
            actor: 'admin@corp.example',
            resourceType: 'identity',
            resourceId: 'id-1',
            resourceName: 'Ada',
            description: 'Erased',
          },
        ],
        total: 1,
      },
      isLoading: false,
      isError: false,
      refetch: vi.fn(),
    } as unknown as ReturnType<typeof useAuditEvents>);

    renderWithProviders(<AuditDashboard />);

    expect(screen.getByText('GDPR erasure executed')).toBeInTheDocument();
    expect(screen.getByText(/Stats unavailable/i)).toBeInTheDocument();
    expect(screen.getByRole('combobox', { name: 'Filter by action' })).toBeInTheDocument();
    expect(screen.getByRole('combobox', { name: 'Filter by severity' })).toBeInTheDocument();
    expect(screen.getByRole('combobox', { name: 'Filter by target system' })).toBeInTheDocument();
  });
});
