import { describe, it, expect, vi } from 'vitest';
import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { PolicyActionsSection } from '../PolicyActionsSection';
import { renderWithProviders } from '../../../test/test-utils';
import { BRAND } from '../../../theme';
import type { Policy, RoleBundle } from '../types';

vi.mock('@api/data', () => ({
  axiosInstance: { get: vi.fn().mockResolvedValue({ data: { entitlements: [] } }) },
}));

const BUNDLE: RoleBundle = {
  id: 'rb-1',
  name: 'Finance Baseline',
  description: 'Finance groups',
  icon: 'DollarOutlined',
  color: BRAND.primary,
  actions: [
    {
      id: 'ba-1',
      type: 'assign_group',
      target: 'entra-id',
      params: { groupName: 'Finance-Users' },
    },
  ],
};

const POLICY: Partial<Policy> = {
  id: 'p-1',
  name: 'Finance Policy',
  actions: [],
};

describe('PolicyActionsSection', () => {
  it('links roleBundleId without duplicating bundle actions inline', async () => {
    let state = { ...POLICY };
    const setEditingPolicy = vi.fn((updater: React.SetStateAction<Partial<Policy>>) => {
      state = typeof updater === 'function' ? updater(state) : updater;
    });
    const setShowRoleBundles = vi.fn();
    const user = userEvent.setup();

    renderWithProviders(
      <PolicyActionsSection
        editingPolicy={state}
        setEditingPolicy={setEditingPolicy}
        roleBundles={[BUNDLE]}
        resolvedBundleActions={[]}
        catalogGroups={[]}
        catalogRoles={[]}
        showRoleBundles
        setShowRoleBundles={setShowRoleBundles}
        updateAction={vi.fn()}
        removeAction={vi.fn()}
        addAction={vi.fn()}
        fetchCatalog={vi.fn()}
        fetchCatalogRoles={vi.fn()}
        getTargetIcon={() => null}
        hasAnyActions={false}
      />,
    );

    await user.click(await screen.findByText('Finance Baseline'));

    expect(state.roleBundleId).toBe('rb-1');
    expect(state.actions).toEqual([]);
  });

  it('disables Add Action, Quick Apply Bundle, and bundle selector when readOnly', () => {
    renderWithProviders(
      <PolicyActionsSection
        editingPolicy={POLICY}
        setEditingPolicy={vi.fn()}
        roleBundles={[BUNDLE]}
        resolvedBundleActions={[]}
        catalogGroups={[]}
        catalogRoles={[]}
        showRoleBundles={false}
        setShowRoleBundles={vi.fn()}
        updateAction={vi.fn()}
        removeAction={vi.fn()}
        addAction={vi.fn()}
        fetchCatalog={vi.fn()}
        fetchCatalogRoles={vi.fn()}
        getTargetIcon={() => null}
        hasAnyActions={false}
        readOnly
      />,
    );

    expect(screen.getByRole('button', { name: /Add Action/i })).toBeDisabled();
    expect(screen.getByRole('button', { name: /Apply Role Bundle/i })).toBeDisabled();
    expect(screen.getByRole('combobox', { name: 'Linked role bundle' })).toBeDisabled();
  });
});
