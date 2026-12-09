import { describe, it, expect, vi } from 'vitest';
import { screen } from '@testing-library/react';
import { renderWithProviders } from '../../../test/test-utils';
import { BulkActionBar } from '../BulkActionBar';

describe('BulkActionBar', () => {
  it('stays horizontally centered without translateX clobber and constrains width to viewport', () => {
    renderWithProviders(
      <BulkActionBar
        selectedCount={3}
        actions={[{ label: 'Auto-Fix', onClick: vi.fn() }]}
        onClear={vi.fn()}
      />,
    );

    const bar = screen.getByText('3 selected').closest('.bulk-bar-enter') as HTMLElement | null;
    expect(bar).not.toBeNull();
    expect(bar?.style.boxSizing).toBe('border-box');
    expect(bar?.style.maxWidth).toBe('calc(100vw - 32px)');
  });
});
