/**
 * The Schedule tab of the Reconciliation page: the tenant's daily reconciliation run.
 *
 * A scheduled run starts with nobody watching. The tab says beside each switch what such a run
 * does and does not do, asks before the schedule goes on, and asks again, with the number of
 * orphan accounts it concerns, before scheduled runs may start orphan cleanups: those disable
 * accounts after the grace period without anyone looking first (Safety Rule 6). It shows whether
 * Temporal really runs the schedule.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { renderWithProviders } from '../../../test/test-utils';
import { ReconciliationSchedule } from '../ReconciliationSchedule';
import { axiosInstance } from '@api/data';
import { usePermission } from '../../../auth';
import type { IReconciliationSchedule } from '../../../interfaces/reconciliation.interface';

vi.mock('@api/data', () => ({
  axiosInstance: { get: vi.fn(), put: vi.fn() },
}));

vi.mock('@api/constants', () => ({
  API_BASE: '/api/v1',
}));

vi.mock('../../../auth', () => ({
  usePermission: vi.fn(),
}));

const mockGet = vi.mocked(axiosInstance.get);
const mockPut = vi.mocked(axiosInstance.put);

const DEFAULTS: IReconciliationSchedule = {
  enabled: false,
  startOrphanCleanups: false,
  timeOfDay: '05:00',
  timeZone: 'UTC',
  notifyOnDrift: true,
  maxDriftsBeforeAlert: 10,
  criticalDriftAlertThreshold: 5,
  configured: false,
  schedule: { state: 'absent' },
};

const ACTIVE: IReconciliationSchedule = {
  ...DEFAULTS,
  enabled: true,
  timeOfDay: '05:30',
  timeZone: 'Europe/Helsinki',
  notifyEmail: 'admin@corp.example',
  configured: true,
  updatedBy: 'policy@corp.example',
  updatedAt: '2026-11-30T10:00:00.000Z',
  schedule: { state: 'active', nextRunAt: '2026-12-01T03:30:00.000Z' },
};

/** GET answers `schedule` and the orphan stats `withoutCleanup`; PUT answers what was sent. */
function serve(schedule: IReconciliationSchedule, withoutCleanup: number | Error = 3) {
  mockGet.mockImplementation(async (url: string) => {
    if (url.endsWith('/reconciliation/orphans/stats')) {
      if (withoutCleanup instanceof Error) throw withoutCleanup;
      return { data: { success: true, total: 4, quarantined: 4, withoutCleanup } };
    }
    return { data: schedule };
  });
  mockPut.mockImplementation(async (_url: string, body: unknown) => ({
    data: { ...schedule, ...(body as object), configured: true },
  }));
}

/** The roles the user has: `policy-admin` includes operator. */
function asRole(role: 'policy-admin' | 'operator') {
  vi.mocked(usePermission).mockImplementation(
    (required: string) => role === 'policy-admin' || required !== 'policy-admin',
  );
}

const switchNamed = (name: string) => screen.findByRole('switch', { name });

async function confirmIn(user: ReturnType<typeof userEvent.setup>, title: string, ok: string) {
  const dialog = (await screen.findByText(title, { selector: '.ant-modal-confirm-title' })).closest(
    '.ant-modal',
  ) as HTMLElement;
  expect(mockPut).not.toHaveBeenCalled();
  await user.click(within(dialog).getByRole('button', { name: ok }));
  return dialog;
}

describe('ReconciliationSchedule', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    asRole('policy-admin');
  });

  it('shows both switches off with 05:00 and UTC for a tenant that has no setting', async () => {
    serve(DEFAULTS);
    renderWithProviders(<ReconciliationSchedule />);

    expect(await switchNamed('Run a reconciliation every day')).not.toBeChecked();
    expect(await switchNamed('Let scheduled runs start orphan cleanups')).not.toBeChecked();
    expect(screen.getByLabelText(/Time of day/)).toHaveValue('05:00');
    expect(screen.getByText('UTC', { selector: '.ant-select-selection-item' })).toBeInTheDocument();
    expect(screen.getByText('Off')).toBeInTheDocument();
  });

  it('says beside each switch what a scheduled run does and does not do', async () => {
    serve(DEFAULTS);
    const user = userEvent.setup();
    renderWithProviders(<ReconciliationSchedule />);

    await switchNamed('Run a reconciliation every day');
    expect(screen.getByText(/It corrects nothing and deletes nothing\./)).toBeInTheDocument();
    expect(screen.getByText(/does nothing else to them/)).toBeInTheDocument();
    expect(screen.queryByText(/without anyone looking first/)).not.toBeInTheDocument();

    // The text follows the switch before anything is saved
    await user.click(await switchNamed('Let scheduled runs start orphan cleanups'));
    expect(screen.getByText(/without anyone looking first/)).toBeInTheDocument();
    expect(screen.queryByText(/does nothing else to them/)).not.toBeInTheDocument();
  });

  it('says what happens on the days the clocks change', async () => {
    serve(DEFAULTS);
    renderWithProviders(<ReconciliationSchedule />);

    await switchNamed('Run a reconciliation every day');
    expect(screen.getByText(/On the day the clocks go forward/)).toBeInTheDocument();
    expect(screen.getByText(/On the day the clocks go back/)).toBeInTheDocument();
  });

  // An ignored drift is an accepted risk: it does not count towards the alert thresholds
  it('says that drifts an admin ignored do not count towards the alert thresholds', async () => {
    serve(DEFAULTS);
    renderWithProviders(<ReconciliationSchedule />);

    await switchNamed('Run a reconciliation every day');
    expect(screen.getByText(/drifts an admin ignored do not\)/)).toBeInTheDocument();
    expect(screen.queryByText(/standing and ignored/)).not.toBeInTheDocument();
  });

  it('asks for confirmation before turning the schedule on and saves the whole setting after it', async () => {
    serve(DEFAULTS);
    const user = userEvent.setup();
    renderWithProviders(<ReconciliationSchedule />);

    await user.click(await switchNamed('Run a reconciliation every day'));
    await user.click(screen.getByRole('button', { name: /Save schedule/ }));
    const dialog = await confirmIn(user, 'Run a reconciliation every day?', 'Turn on');

    expect(dialog).toHaveTextContent('05:00');
    expect(dialog).toHaveTextContent(/records drifts and corrects none/);
    expect(dialog).toHaveTextContent(/does nothing else to them/);
    expect(dialog).toHaveTextContent(/skipped while another run is open/);
    await waitFor(() =>
      expect(mockPut).toHaveBeenCalledWith('/api/v1/reconciliation/schedule', {
        enabled: true,
        startOrphanCleanups: false,
        timeOfDay: '05:00',
        timeZone: 'UTC',
        notifyOnDrift: true,
        maxDriftsBeforeAlert: 10,
        criticalDriftAlertThreshold: 5,
      }),
    );
  });

  it('asks, with the number of orphans without a cleanup, before scheduled runs may start orphan cleanups', async () => {
    serve(ACTIVE, 3);
    const user = userEvent.setup();
    renderWithProviders(<ReconciliationSchedule />);

    await user.click(await switchNamed('Let scheduled runs start orphan cleanups'));
    await user.click(screen.getByRole('button', { name: /Save schedule/ }));
    const dialog = (
      await screen.findByText('Let scheduled runs start orphan cleanups?', {
        selector: '.ant-modal-confirm-title',
      })
    ).closest('.ant-modal') as HTMLElement;

    expect(
      await within(dialog).findByText(
        /3 orphan accounts are listed without a cleanup now\. From the next scheduled run on, each of them, and every orphan account a scheduled run finds, is disabled after the grace period unless someone adopts or ignores it first\./,
      ),
    ).toBeInTheDocument();
    const ok = within(dialog).getByRole('button', { name: 'Let them start' });
    expect(ok).toHaveClass('ant-btn-dangerous');
    expect(mockPut).not.toHaveBeenCalled();
    await user.click(ok);

    await waitFor(() =>
      expect(mockPut).toHaveBeenCalledWith(
        '/api/v1/reconciliation/schedule',
        expect.objectContaining({ enabled: true, startOrphanCleanups: true }),
      ),
    );
  });

  it('says so in place of the number when the orphan count cannot be read', async () => {
    serve(ACTIVE, new Error('Network Error'));
    const user = userEvent.setup();
    renderWithProviders(<ReconciliationSchedule />);

    await user.click(await switchNamed('Let scheduled runs start orphan cleanups'));
    await user.click(screen.getByRole('button', { name: /Save schedule/ }));

    expect(
      await screen.findByText(
        /The number of orphan accounts listed without a cleanup could not be read/,
      ),
    ).toBeInTheDocument();
  });

  it('saves nothing when a confirmation is cancelled', async () => {
    serve(DEFAULTS);
    const user = userEvent.setup();
    renderWithProviders(<ReconciliationSchedule />);

    await user.click(await switchNamed('Run a reconciliation every day'));
    await user.click(screen.getByRole('button', { name: /Save schedule/ }));
    const dialog = (
      await screen.findByText('Run a reconciliation every day?', {
        selector: '.ant-modal-confirm-title',
      })
    ).closest('.ant-modal') as HTMLElement;
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));

    await waitFor(() => expect(dialog).not.toBeVisible());
    expect(mockPut).not.toHaveBeenCalled();
  });

  it('saves a changed time without a confirmation while the schedule stays on', async () => {
    serve(ACTIVE);
    const user = userEvent.setup();
    renderWithProviders(<ReconciliationSchedule />);

    const time = await screen.findByLabelText(/Time of day/);
    await user.clear(time);
    await user.type(time, '06:15');
    await user.click(screen.getByRole('button', { name: /Save schedule/ }));

    await waitFor(() =>
      expect(mockPut).toHaveBeenCalledWith(
        '/api/v1/reconciliation/schedule',
        expect.objectContaining({ enabled: true, timeOfDay: '06:15' }),
      ),
    );
    expect(document.querySelector('.ant-modal-confirm')).toBeNull();
  });

  it('refuses a time that is not HH:mm before asking the API', async () => {
    serve(ACTIVE);
    const user = userEvent.setup();
    renderWithProviders(<ReconciliationSchedule />);

    const time = await screen.findByLabelText(/Time of day/);
    await user.clear(time);
    await user.type(time, '6:15');
    await user.click(screen.getByRole('button', { name: /Save schedule/ }));

    expect(await screen.findByText(/A time as HH:mm/)).toBeInTheDocument();
    expect(mockPut).not.toHaveBeenCalled();
  });

  it('an operator sees the setting and cannot change it', async () => {
    asRole('operator');
    serve(ACTIVE);
    renderWithProviders(<ReconciliationSchedule />);

    expect(await switchNamed('Run a reconciliation every day')).toBeChecked();
    expect(await switchNamed('Run a reconciliation every day')).toBeDisabled();
    expect(screen.getByLabelText(/Time of day/)).toBeDisabled();
    expect(screen.queryByRole('button', { name: /Save schedule/ })).not.toBeInTheDocument();
    expect(screen.getByText(/Next run:/)).toBeInTheDocument();
    expect(screen.getByText(/Last changed .* by policy@corp\.example/)).toBeInTheDocument();
  });

  it('warns when the schedule is on and Temporal has it paused, with the note', async () => {
    serve({ ...ACTIVE, schedule: { state: 'paused', note: 'paused for maintenance' } });
    renderWithProviders(<ReconciliationSchedule />);

    expect(await screen.findByText(/The schedule is paused in Temporal/)).toBeInTheDocument();
    expect(screen.getByText(/paused for maintenance/)).toBeInTheDocument();
    expect(screen.queryByText(/Next run:/)).not.toBeInTheDocument();
  });

  it("shows the API's reason when a save is refused", async () => {
    serve(ACTIVE);
    mockPut.mockRejectedValue(
      Object.assign(new Error('Request failed with status code 400'), {
        response: {
          status: 400,
          data: {
            statusCode: 400,
            message:
              'Temporal refused the schedule: timeZone Europe/Helsinki with timeOfDay 06:15 is not a time it knows.',
          },
        },
      }),
    );
    const user = userEvent.setup();
    renderWithProviders(<ReconciliationSchedule />);

    const time = await screen.findByLabelText(/Time of day/);
    await user.clear(time);
    await user.type(time, '06:15');
    await user.click(screen.getByRole('button', { name: /Save schedule/ }));

    expect(
      await screen.findByText(/Temporal refused the schedule: timeZone Europe\/Helsinki/),
    ).toBeInTheDocument();
  });

  it('locks save while fetchOrphanStats and confirmation dialog are in flight (P4-21)', async () => {
    let resolveStats!: (v: unknown) => void;
    mockGet.mockImplementation((url: string) => {
      if (url.endsWith('/reconciliation/orphans/stats')) {
        return new Promise((r) => (resolveStats = r));
      }
      return Promise.resolve({ data: ACTIVE });
    });
    const user = userEvent.setup();
    renderWithProviders(<ReconciliationSchedule />);

    await user.click(await switchNamed('Let scheduled runs start orphan cleanups'));
    const saveBtn = screen.getByRole('button', { name: /Save schedule/ });
    await user.click(saveBtn);
    await user.click(saveBtn);
    expect(saveBtn).toBeDisabled();

    resolveStats({ data: { success: true, total: 1, quarantined: 1, withoutCleanup: 1 } });
    expect(
      await screen.findByText('Let scheduled runs start orphan cleanups?', {
        selector: '.ant-modal-confirm-title',
      }),
    ).toBeInTheDocument();
    expect(
      screen.getAllByText('Let scheduled runs start orphan cleanups?', {
        selector: '.ant-modal-confirm-title',
      }),
    ).toHaveLength(1);
  });
});
