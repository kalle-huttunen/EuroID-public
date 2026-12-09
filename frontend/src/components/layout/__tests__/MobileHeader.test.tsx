import { describe, it, expect, vi, beforeEach } from 'vitest';
import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { renderWithProviders } from '../../../test/test-utils';
import { MobileHeader } from '../MobileHeader';
import { useCommandPaletteStore } from '@stores/command-palette-store';

vi.mock('@api/realtime', () => ({
  useRealTimeEvents: vi.fn(),
}));

vi.mock('antd', async (importOriginal) => {
  const actual = await importOriginal<typeof import('antd')>();
  return {
    ...actual,
    Grid: {
      ...actual.Grid,
      useBreakpoint: () => ({ xs: true, sm: false, md: false }),
    },
  };
});

describe('MobileHeader', () => {
  beforeEach(() => {
    useCommandPaletteStore.getState().setOpen(false);
  });

  it('renders a semantic header landmark with a search button that opens CommandPalette', async () => {
    const user = userEvent.setup();
    renderWithProviders(<MobileHeader />);

    expect(screen.getByRole('banner')).toBeInTheDocument();
    const searchBtn = screen.getByRole('button', { name: /search identities/i });
    await user.click(searchBtn);

    expect(useCommandPaletteStore.getState().open).toBe(true);
  });
});
