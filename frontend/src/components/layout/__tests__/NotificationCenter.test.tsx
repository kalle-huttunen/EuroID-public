import { describe, it, expect, vi, beforeEach } from 'vitest';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { renderWithProviders } from '../../../test/test-utils';
import { NotificationCenter } from '../NotificationCenter';
import { useRealTimeEvents } from '@api/realtime';

vi.mock('@api/realtime', () => ({
  useRealTimeEvents: vi.fn(),
}));

describe('NotificationCenter', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('renders a responsive popup panel and restores focus to trigger on Escape', async () => {
    const user = userEvent.setup();
    renderWithProviders(<NotificationCenter />);

    const trigger = screen.getByRole('button', { name: /notifications/i });
    await user.click(trigger);

    const dialog = await screen.findByRole('dialog', { name: /notifications/i });
    expect(dialog).toBeInTheDocument();
    expect(dialog).toHaveStyle({ maxWidth: 'calc(100vw - 24px)' });

    await user.keyboard('{Escape}');
    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: /notifications/i })).toBeNull(),
    );
    expect(trigger).toHaveFocus();
  });

  it('subscribes to the exact backend VALID_ROOMS including analytics (P1-21)', () => {
    renderWithProviders(<NotificationCenter />);
    const rooms = vi.mocked(useRealTimeEvents).mock.calls[0]?.[0];
    expect(rooms).toEqual([
      'anomalies',
      'provisioning',
      'drift',
      'reviews',
      'analytics',
      'system',
      'pipeline',
    ]);
  });
});
