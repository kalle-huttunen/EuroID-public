import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import { mockAuthValue, renderWithProviders } from '../../../test/test-utils';
import { BlueprintCanvas } from '../BlueprintCanvas';
import { usePolicyDraftStore } from '@stores/policy-draft-store';

const { mockGet, mockPost, realtimeHandlers } = vi.hoisted(() => ({
  mockGet: vi.fn(),
  mockPost: vi.fn(),
  realtimeHandlers: {} as Record<string, (event: { eventType: string; payload: unknown }) => void>,
}));

vi.mock('@api/data', () => ({
  axiosInstance: {
    get: (...args: unknown[]) => mockGet(...args),
    post: (...args: unknown[]) => mockPost(...args),
    patch: vi.fn(),
  },
}));
vi.mock('@api/realtime', () => ({
  useRealTimeEvents: (
    room: string,
    handler: (event: { eventType: string; payload: unknown }) => void,
  ) => {
    realtimeHandlers[room] = handler;
  },
}));
vi.mock('@api/resource-hooks', () => ({
  useList: () => ({ data: { data: [] } }),
  useInvalidate: () => vi.fn(),
}));
vi.mock('@stores/connector-store', () => ({
  useConnectorStore: () => ({
    ensureSynced: () => Promise.resolve(),
    syncFromBackend: () => Promise.resolve(),
    isInstalled: () => true,
    getConfig: () => undefined,
    updateConfig: vi.fn(),
    installed: [{ connectorName: 'entra-id', config: {}, installedAt: '' }],
    syncError: null,
  }),
}));
vi.mock('../ImpactAnalysisModal', () => ({ ImpactAnalysisModal: () => null }));
vi.mock('../DeployModal', () => ({ DeployModal: () => null }));
vi.mock('../ConfigDrawer', () => ({
  ConfigDrawer: ({
    open,
    selectedNode,
    onTargetConfigSaved,
  }: {
    open: boolean;
    selectedNode: { id: string } | null;
    onTargetConfigSaved?: (nodeId: string) => void;
  }) =>
    open && selectedNode ? (
      <button type="button" onClick={() => onTargetConfigSaved?.(selectedNode.id)}>
        Simulate Credential Save
      </button>
    ) : null,
}));
vi.mock('../EdgeConditionPopover', () => ({
  EdgeConditionPopover: ({
    edgeId,
    onSave,
  }: {
    edgeId: string;
    onSave: (id: string, d: unknown) => void;
  }) => (
    <div data-testid="edge-popover">
      <button
        type="button"
        onClick={() => onSave(edgeId, { conditionsEnabled: true, conditionGroups: [] })}
      >
        Apply Edge Condition
      </button>
    </div>
  ),
  getEdgeConditionTooltip: () => '',
}));

const CANVAS = {
  nodes: [
    {
      id: 'csv-hr-source',
      type: 'connectorNode',
      position: { x: 50, y: 250 },
      data: { label: { text: 'CSV HR', icon: 'FileTextOutlined' }, role: 'source', type: 'csv-hr' },
    },
    {
      id: 'euroid-core',
      type: 'connectorNode',
      position: { x: 350, y: 250 },
      data: { label: { text: 'EuroID Brain', icon: 'RobotOutlined' }, role: 'brain' },
    },
    {
      id: 'entra-target',
      type: 'connectorNode',
      position: { x: 650, y: 250 },
      data: {
        label: { text: 'Entra ID', icon: 'CloudOutlined' },
        role: 'target',
        type: 'entra-id',
      },
    },
  ],
  edges: [
    { id: 'e-src', source: 'csv-hr-source', target: 'euroid-core' },
    { id: 'e-tgt', source: 'euroid-core', target: 'entra-target' },
  ],
  connectorConfigs: {},
};

const authAs = (roles: string[]) => ({
  ...mockAuthValue,
  user: { ...mockAuthValue.user, profile: { ...mockAuthValue.user.profile, roles } },
});

describe('BlueprintCanvas role gating, dirty tracking, and target health re-check', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    usePolicyDraftStore.getState().reset();
    mockGet.mockImplementation(async (url: string) => {
      if (url.endsWith('/blueprints/latest'))
        return { data: { success: true, data: CANVAS }, revision: 1 };
      if (url.endsWith('/blueprints/pipeline-status')) return { data: { status: 'PAUSED' } };
      if (url.includes('/blueprints/health/')) return { data: { status: 'offline' } };
      return { data: [] };
    });
    mockPost.mockResolvedValue({ data: { success: true, nodeCount: 3, revision: 2 } });
  });

  it('hides NodePalette, Resume Pipeline, and prevents edge condition edits for operator', async () => {
    renderWithProviders(<BlueprintCanvas />, { authValue: authAs(['operator']) });

    expect(await screen.findByText('Entra ID')).toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'Policy nodes' })).not.toBeInTheDocument();

    act(() => {
      realtimeHandlers.pipeline?.({
        eventType: 'pipeline.circuit_breaker_triggered',
        payload: { message: 'Paused', errorRate: 0.2, threshold: 5 },
      });
    });

    expect(await screen.findByText(/Pipeline auto-paused/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Resume Pipeline/i })).not.toBeInTheDocument();

    const edge = document.querySelector('[data-id="e-tgt"] .react-flow__edge-interaction');
    if (edge) fireEvent.click(edge);
    expect(screen.queryByTestId('edge-popover')).not.toBeInTheDocument();
  });

  it('marks toolbar dirty when canvas connector nodes change, clears on Save, and rechecks target health after credential save', async () => {
    renderWithProviders(<BlueprintCanvas />, {
      authValue: authAs(['policy-admin', 'connector-admin']),
    });

    expect(await screen.findByText('Entra ID')).toBeInTheDocument();
    await waitFor(() =>
      expect(mockGet).toHaveBeenCalledWith(
        '/api/v1/blueprints/health/entra-target',
        expect.anything(),
      ),
    );

    const initialHealthCalls = mockGet.mock.calls.filter(([u]) =>
      u.includes('/blueprints/health/entra-target'),
    ).length;

    // Trigger target credential save from ConfigDrawer
    fireEvent.click(screen.getByText('Entra ID'));
    fireEvent.click(await screen.findByRole('button', { name: 'Simulate Credential Save' }));

    await waitFor(() =>
      expect(
        mockGet.mock.calls.filter(([u]) => u.includes('/blueprints/health/entra-target')).length,
      ).toBeGreaterThan(initialHealthCalls),
    );

    // Add connector via toolbar menu -> toolbar displays Unsaved changes -> Save clears it
    expect(screen.queryByText('Unsaved changes')).not.toBeInTheDocument();
    fireEvent.mouseEnter(screen.getByRole('button', { name: /add connector/i }));
    const entraMenuItem = await screen.findByRole('menuitem', { name: /Entra/i });
    fireEvent.click(entraMenuItem);

    expect(await screen.findByText('Unsaved changes')).toBeInTheDocument();
    fireEvent.click(screen.getByText('Save').closest('button')!);
    await waitFor(() => expect(screen.queryByText('Unsaved changes')).not.toBeInTheDocument());
  });
});
