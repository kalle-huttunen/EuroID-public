import { describe, it, expect, vi, afterEach } from 'vitest';
import { screen } from '@testing-library/react';
import { renderWithProviders } from '../../../test/test-utils';
import { EdgeConditionPopover } from '../EdgeConditionPopover';

describe('EdgeConditionPopover', () => {
  const originalWidth = window.innerWidth;

  afterEach(() => {
    Object.defineProperty(window, 'innerWidth', { value: originalWidth, configurable: true });
  });

  it('clamps horizontal position within narrow mobile viewports and exposes accessible labels', () => {
    Object.defineProperty(window, 'innerWidth', { value: 375, configurable: true });

    const { container } = renderWithProviders(
      <EdgeConditionPopover
        edgeId="edge-1"
        edgeData={{ conditionsEnabled: true, conditionGroups: [] }}
        position={{ x: 10, y: 10 }}
        onSave={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    const card = container.querySelector('.ant-card') as HTMLElement;
    expect(card).not.toBeNull();
    expect(parseFloat(card.style.left)).toBeGreaterThanOrEqual(8);
    expect(card.style.maxWidth).toBe('calc(100vw - 16px)');

    expect(screen.getByRole('combobox', { name: /Condition field/i })).toBeInTheDocument();
    expect(screen.getByRole('combobox', { name: /Condition operator/i })).toBeInTheDocument();
  });
});
