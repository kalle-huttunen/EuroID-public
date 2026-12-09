import { describe, it, expect, vi } from 'vitest';
import { screen } from '@testing-library/react';
import { renderWithProviders } from '../../../test/test-utils';
import { MobileCardView } from '../MobileCardView';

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

describe('MobileCardView', () => {
  it('renders mobile loading skeletons instead of desktop table while loading on mobile', () => {
    const { container } = renderWithProviders(
      <MobileCardView<{ id: string; name: string }>
        dataSource={[]}
        loading
        renderCard={(item) => <div>{item.name}</div>}
      >
        <div data-testid="desktop-table">Desktop Table</div>
      </MobileCardView>,
    );

    expect(screen.queryByTestId('desktop-table')).not.toBeInTheDocument();
    expect(container.querySelectorAll('.ant-skeleton').length).toBeGreaterThan(0);
  });
});
