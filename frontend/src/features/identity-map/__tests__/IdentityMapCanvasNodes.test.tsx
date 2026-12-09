import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fireEvent, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Route, Routes } from 'react-router-dom';
import { ReactFlow } from '@xyflow/react';
import { renderWithProviders } from '../../../test/test-utils';
import { AdminAccountNode } from '../canvas/AdminAccountNode';
import { DriftBadge } from '../canvas/DriftBadge';
import { EntitlementChip } from '../canvas/EntitlementChip';
import { IdentityMapCanvas } from '../IdentityMapCanvas';
import { useIdentityEntitlements } from '../hooks/useIdentityEntitlements';

const mockUseIdentityEntitlements = vi.fn();
vi.mock('../hooks/useIdentityEntitlements', () => ({
  useIdentityEntitlements: (...args: unknown[]) => mockUseIdentityEntitlements(...args),
}));

const baseData = {
  identity: {
    _id: 'u-map-1',
    displayName: 'Ada Lovelace',
    email: 'a•••@corp.example',
    jobTitle: 'Architect',
    status: 'ACTIVE',
  },
  provisioning: [{ targetSystem: 'entra', status: 'SYNCED' }],
  entitlements: [
    {
      id: 'e-1',
      entitlement: 'SG-Engineering',
      type: 'group',
      source: 'Engineering baseline',
      targetSystem: 'entra-id',
      grantedBy: 'policy',
      status: 'Active',
    },
  ],
  policyIntent: {
    operations: [
      {
        type: 'group',
        action: 'add',
        target: 'entra-id',
        targetId: 'SG-Engineering',
        sourcePolicy: 'Engineering baseline',
      },
    ],
  },
  drifts: [
    {
      id: 'd-1',
      tenantId: 't-1',
      type: 'FIELD_MISMATCH',
      severity: 'medium',
      userId: 'u-map-1',
      userDisplayName: 'Ada Lovelace',
      userEmail: 'a•••@corp.example',
      targetSystem: 'entra-id',
      field: 'jobTitle',
      hubValue: 'Architect',
      targetValue: 'Engineer',
      detectedAt: '2026-11-22T10:00:00.000Z',
      autoCorrectEligible: true,
      status: 'open',
    },
  ],
  riskScore: null,
  adminAccounts: [],
  catalogBySystem: {},
};

describe('Identity Map canvas nodes and error handling (B4)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockUseIdentityEntitlements.mockReturnValue({
      data: baseData,
      isLoading: false,
      isError: false,
      adminAccountsError: false,
      refetch: vi.fn(),
    });
  });

  it('AdminAccountNode renders Active, Activating, Deactivating, and Inactive for AdminSessionStatus (P2-10)', () => {
    renderWithProviders(
      <ReactFlow
        nodes={[
          {
            id: 'a-active',
            type: 'adminAccountNode',
            position: { x: 0, y: 0 },
            data: { identityId: 'adm-11111111', adminTier: 'TIER_0', status: 'ACTIVE' },
          },
          {
            id: 'a-activating',
            type: 'adminAccountNode',
            position: { x: 200, y: 0 },
            data: { identityId: 'adm-22222222', adminTier: 'TIER_1', status: 'ACTIVATING' },
          },
          {
            id: 'a-deactivating',
            type: 'adminAccountNode',
            position: { x: 400, y: 0 },
            data: { identityId: 'adm-33333333', adminTier: 'TIER_2', status: 'DEACTIVATING' },
          },
          {
            id: 'a-inactive',
            type: 'adminAccountNode',
            position: { x: 600, y: 0 },
            data: { identityId: 'adm-44444444', adminTier: 'TIER_2', status: 'INACTIVE' },
          },
        ]}
        nodeTypes={{ adminAccountNode: AdminAccountNode }}
        nodesDraggable={false}
        panOnDrag={false}
      />,
    );

    expect(screen.getByText('Active')).toBeInTheDocument();
    expect(screen.getByText('Activating')).toBeInTheDocument();
    expect(screen.getByText('Deactivating')).toBeInTheDocument();
    expect(screen.getByText('Inactive')).toBeInTheDocument();
  });

  it('DriftBadge calls onClick on Enter and Space keyboard activation and prevents Space scroll (P2-11)', () => {
    const onClick = vi.fn();
    renderWithProviders(<DriftBadge count={2} onClick={onClick} />);
    const badge = screen.getByRole('button', { name: '2 drifts detected' });

    fireEvent.keyDown(badge, { key: 'Enter' });
    const spaceAllowed = fireEvent.keyDown(badge, { key: ' ' });
    expect(onClick).toHaveBeenCalledTimes(2);
    expect(spaceAllowed).toBe(false);
  });

  it('EntitlementChip invokes onSelect on Enter and Space key press (P2-25)', () => {
    const onSelect = vi.fn();
    renderWithProviders(
      <ReactFlow
        nodes={[
          {
            id: 'ent-1',
            type: 'entitlementChip',
            position: { x: 0, y: 0 },
            width: 180,
            height: 40,
            measured: { width: 180, height: 40 },
            data: {
              name: 'SG-Engineering',
              type: 'Group',
              origin: 'POLICY',
              isProvisioned: true,
              onSelect,
            },
          },
        ]}
        nodeTypes={{ entitlementChip: EntitlementChip }}
        nodesDraggable={false}
        panOnDrag={false}
      />,
    );

    const chip = screen.getByRole('button', { name: 'Entitlement: SG-Engineering (Group)' });
    fireEvent.keyDown(chip, { key: 'Enter' });
    const spaceAllowed = fireEvent.keyDown(chip, { key: ' ' });
    expect(onSelect).toHaveBeenCalledTimes(2);
    expect(spaceAllowed).toBe(false);
  });

  it('IdentityMapCanvas retries via refetch() instead of location.reload() and warns on adminAccountsError (P2-22, P2-27)', async () => {
    const refetch = vi.fn();
    const reloadSpy = vi.fn();
    const originalLocation = window.location;
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: { ...originalLocation, reload: reloadSpy },
    });

    try {
      mockUseIdentityEntitlements.mockReturnValue({
        data: baseData,
        isLoading: false,
        isError: true,
        adminAccountsError: false,
        refetch,
      });
      const user = userEvent.setup();
      const { unmount } = renderWithProviders(
        <Routes>
          <Route path="/identities/:id/map" element={<IdentityMapCanvas />} />
        </Routes>,
        { initialRoute: '/identities/u-map-1/map' },
      );

      await user.click(await screen.findByRole('button', { name: 'Retry' }));
      expect(refetch).toHaveBeenCalledTimes(1);
      expect(reloadSpy).not.toHaveBeenCalled();
      unmount();

      mockUseIdentityEntitlements.mockReturnValue({
        data: baseData,
        isLoading: false,
        isError: false,
        adminAccountsError: true,
        refetch,
      });
      renderWithProviders(
        <Routes>
          <Route path="/identities/:id/map" element={<IdentityMapCanvas />} />
        </Routes>,
        { initialRoute: '/identities/u-map-1/map' },
      );

      await waitFor(() => {
        expect(mockUseIdentityEntitlements).toHaveBeenCalledWith('u-map-1');
        expect(screen.getByText(/Linked admin accounts could not be loaded/)).toBeInTheDocument();
      });
    } finally {
      Object.defineProperty(window, 'location', {
        configurable: true,
        value: originalLocation,
      });
    }
  });
});

// Keep import referenced so lint stays clean
void useIdentityEntitlements;
