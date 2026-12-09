import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, act } from '@testing-library/react';
import { ProvisioningProgress } from '../ProvisioningProgress';

const get = vi.fn();
vi.mock('@api/data', () => ({ axiosInstance: { get: (...args: unknown[]) => get(...args) } }));

// Hunt 2026-11-25 08 F9: polling stopped only for COMPLETED and FAILED, and every status but
// RUNNING showed as a green tag
describe('ProvisioningProgress', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    get.mockReset();
  });
  afterEach(() => vi.useRealTimers());

  it.each(['CANCELLED', 'TERMINATED', 'TIMED_OUT'])(
    'stops polling a %s workflow and does not show it as a success',
    async (status) => {
      get.mockResolvedValue({ data: { workflowId: 'wf-1', status, currentStep: 'done' } });
      render(<ProvisioningProgress visible workflowId="wf-1" userName="Ada" onClose={vi.fn()} />);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      const calls = get.mock.calls.length;

      await act(async () => {
        await vi.advanceTimersByTimeAsync(60_000);
      });

      expect(get.mock.calls.length).toBe(calls);
      const tag = screen.getByText(`Status: ${status}`);
      expect(tag.className).not.toContain('green');
    },
  );

  it('maps FETCH_USERS as active, resets on workflowId change, and stops spinner when closed (P7-15)', async () => {
    get
      .mockResolvedValueOnce({
        data: { workflowId: 'wf-1', status: 'COMPLETED', currentStep: 'COMPLETED', percent: 100 },
      })
      .mockResolvedValueOnce({
        data: { workflowId: 'wf-2', status: 'RUNNING', currentStep: 'FETCH_USERS', percent: 45 },
      });

    const { rerender } = render(
      <ProvisioningProgress visible workflowId="wf-1" userName="Ada" onClose={vi.fn()} />,
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(screen.getByText('Status: COMPLETED')).toBeInTheDocument();
    // No spinning sync icon when workflow has closed
    expect(document.querySelector('.anticon-sync.anticon-spin')).toBeNull();
    expect(document.querySelector('.ant-progress-status-active')).toBeNull();

    rerender(<ProvisioningProgress visible workflowId="wf-2" userName="Grace" onClose={vi.fn()} />);
    // Stale COMPLETED status must clear before wf-2 resolves
    expect(screen.queryByText('Status: COMPLETED')).toBeNull();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(screen.getByText('Current Step: FETCH_USERS')).toBeInTheDocument();
    expect(screen.getByText(/Fetching .* from source system/i)).toBeInTheDocument();
  });
});
