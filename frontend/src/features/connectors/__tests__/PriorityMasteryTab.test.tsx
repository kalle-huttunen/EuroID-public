import { describe, it, expect, vi } from 'vitest';
import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { PriorityMasteryTab } from '../PriorityMasteryTab';
import { renderWithProviders } from '../../../test/test-utils';

describe('PriorityMasteryTab', () => {
  it('renders keyboard-accessible remove buttons and blocks changes when readOnly', async () => {
    const onChange = vi.fn();
    const user = userEvent.setup();
    renderWithProviders(
      <PriorityMasteryTab
        value={{
          ingestPriority: 1,
          contractTag: 'PRIMARY',
          masteryFields: ['custom_cost_center'],
        }}
        onChange={onChange}
        readOnly
      />,
    );

    const removeBtn = screen.getByRole('button', {
      name: 'Remove custom field custom_cost_center',
    });
    expect(removeBtn).toBeDisabled();
    expect(screen.getByLabelText('Add custom field')).toBeDisabled();

    await user.click(removeBtn);
    expect(onChange).not.toHaveBeenCalled();
  });

  it('removes a custom mastered field when editable', async () => {
    const onChange = vi.fn();
    const user = userEvent.setup();
    renderWithProviders(
      <PriorityMasteryTab
        value={{
          ingestPriority: 1,
          contractTag: 'PRIMARY',
          masteryFields: ['custom_cost_center'],
        }}
        onChange={onChange}
      />,
    );

    await user.click(
      screen.getByRole('button', { name: 'Remove custom field custom_cost_center' }),
    );
    expect(onChange).toHaveBeenCalledWith(expect.objectContaining({ masteryFields: [] }));
  });
});
