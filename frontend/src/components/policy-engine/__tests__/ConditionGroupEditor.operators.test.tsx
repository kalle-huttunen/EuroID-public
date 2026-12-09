import { describe, it, expect, vi } from 'vitest';
import { fireEvent, screen } from '@testing-library/react';
import { ConfigProvider } from 'antd';
import { ConditionGroupEditor } from '../ConditionGroupEditor';
import type { ConditionGroup } from '../types';
import { renderWithProviders } from '../../../test/test-utils';

const BASE_GROUPS: ConditionGroup[] = [
  {
    id: 'g-1',
    join: 'AND',
    conditions: [
      { id: 'c-1', field: 'department', operator: 'equals', value: 'Engineering' },
      { id: 'c-2', field: 'location', operator: 'equals', value: 'Helsinki' },
    ],
  },
];

describe('ConditionGroupEditor operators and accessibility', () => {
  it('renders accessible labels on join selector and condition controls', () => {
    renderWithProviders(
      <ConditionGroupEditor
        conditionGroups={BASE_GROUPS}
        updateConditionGroup={vi.fn()}
        updateCondition={vi.fn()}
        addCondition={vi.fn()}
        removeCondition={vi.fn()}
      />,
    );

    expect(screen.getByRole('radiogroup', { name: 'Condition group join' })).toBeInTheDocument();
    expect(screen.getAllByRole('combobox', { name: 'Condition field' })[0]).toBeInTheDocument();
    expect(screen.getAllByRole('combobox', { name: 'Condition operator' })[0]).toBeInTheDocument();
    expect(screen.getAllByLabelText('Condition value')[0]).toBeInTheDocument();
  });

  it('coerces condition values between scalar and array when toggling in/not_in', () => {
    const updateCondition = vi.fn();
    const singleGroup: ConditionGroup[] = [
      {
        id: 'g-1',
        join: 'AND',
        conditions: [{ id: 'c-1', field: 'department', operator: 'equals', value: 'Engineering' }],
      },
    ];
    const { container, rerender } = renderWithProviders(
      <ConfigProvider virtual={false}>
        <ConditionGroupEditor
          conditionGroups={singleGroup}
          updateConditionGroup={vi.fn()}
          updateCondition={updateCondition}
          addCondition={vi.fn()}
          removeCondition={vi.fn()}
        />
      </ConfigProvider>,
    );

    fireEvent.mouseDown(screen.getByRole('combobox', { name: 'Condition operator' }));
    const inOption = Array.from(
      container.ownerDocument.querySelectorAll('.ant-select-item-option'),
    ).find((el) => el.textContent?.trim() === 'is one of');
    fireEvent.click(inOption as Element);

    expect(updateCondition).toHaveBeenCalledWith('g-1', 'c-1', {
      operator: 'in',
      value: ['Engineering'],
    });

    updateCondition.mockClear();
    rerender(
      <ConfigProvider virtual={false}>
        <ConditionGroupEditor
          conditionGroups={[
            {
              id: 'g-1',
              join: 'AND',
              conditions: [
                { id: 'c-1', field: 'department', operator: 'in', value: ['Sales', 'Marketing'] },
              ],
            },
          ]}
          updateConditionGroup={vi.fn()}
          updateCondition={updateCondition}
          addCondition={vi.fn()}
          removeCondition={vi.fn()}
        />
      </ConfigProvider>,
    );

    fireEvent.mouseDown(screen.getByRole('combobox', { name: 'Condition operator' }));
    const equalsOption = Array.from(
      container.ownerDocument.querySelectorAll('.ant-select-item-option'),
    ).find((el) => el.textContent?.trim() === 'equals');
    fireEvent.click(equalsOption as Element);

    expect(updateCondition).toHaveBeenCalledWith('g-1', 'c-1', {
      operator: 'equals',
      value: 'Sales',
    });
  });
});
