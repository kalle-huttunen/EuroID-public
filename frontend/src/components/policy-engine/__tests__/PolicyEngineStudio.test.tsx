import { describe, it, expect, vi, beforeEach } from 'vitest';
import { screen, waitFor, fireEvent } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { PolicyEngineStudio } from '../PolicyEngineStudio';
import { renderWithProviders } from '../../../test/test-utils';
import { BRAND } from '../../../theme';
import type { Policy, RoleBundle } from '../types';

const mockGet = vi.fn();
const mockPost = vi.fn();
const mockPatch = vi.fn();

vi.mock('@api/data', () => ({
  axiosInstance: {
    get: (...args: unknown[]) => mockGet(...args),
    post: (...args: unknown[]) => mockPost(...args),
    patch: (...args: unknown[]) => mockPatch(...args),
  },
}));

const EXISTING_POLICY: Policy = {
  id: 'policy-1',
  name: 'Existing Policy',
  description: 'Grants baseline group access',
  priority: 1,
  risk: 'Low',
  status: 'active',
  conditionGroups: [
    {
      id: 'cg-1',
      join: 'AND',
      conditions: [{ id: 'c-1', field: 'department', operator: 'equals', value: 'Engineering' }],
    },
  ],
  actions: [
    {
      id: 'a-1',
      type: 'assign_group',
      target: 'entra-id',
      params: { groupName: 'Eng-All' },
    },
  ],
};

const BUNDLE: RoleBundle = {
  id: 'rb-1',
  name: 'Standard Employee',
  description: 'Baseline access bundle',
  icon: 'UserOutlined',
  color: BRAND.primary,
  actions: [
    {
      id: 'ba-1',
      type: 'assign_group',
      target: 'entra-id',
      params: { groupName: 'All-Staff' },
    },
    {
      id: 'ba-2',
      type: 'assign_license',
      target: 'entra-id',
      params: { licenseSku: 'ENTERPRISEPACK' },
    },
  ],
};

function setupDefaultMocks() {
  mockGet.mockImplementation(async (url: string) => {
    if (url === '/api/v1/policy') {
      return { data: [EXISTING_POLICY] };
    }
    if (url.endsWith('/impact')) {
      return { data: { matchedCount: 4 } };
    }
    if (url === '/api/v1/policy/review-exclusions/counts') {
      return { data: { counts: [] } };
    }
    if (url === '/api/v1/role-bundles') {
      return { data: [BUNDLE] };
    }
    if (url.startsWith('/api/v1/entitlement-catalog')) {
      return { data: { entitlements: [] } };
    }
    return { data: [] };
  });
}

describe('PolicyEngineStudio flows', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setupDefaultMocks();
  });

  it('preserves unsaved draft edits across PolicyEditor -> Preview Impact -> Back to Editor', async () => {
    mockPost.mockResolvedValue({
      data: {
        totalUsers: 10,
        matchedCount: 4,
        matchPercentage: 40,
        matchedUsers: [],
        actionsBySystem: { 'entra-id': 1 },
        totalOperations: 4,
      },
    });
    const user = userEvent.setup();
    renderWithProviders(<PolicyEngineStudio />);

    await screen.findByText('Existing Policy');
    await user.click(screen.getByText('Existing Policy'));

    const nameInput = await screen.findByLabelText('Policy name');
    fireEvent.change(nameInput, { target: { value: 'Edited Draft Name' } });

    await user.click(screen.getByRole('button', { name: /Preview Impact/i }));
    await screen.findByRole('button', { name: /Back to Editor/i });
    await user.click(screen.getByRole('button', { name: /Back to Editor/i }));

    expect(await screen.findByLabelText('Policy name')).toHaveValue('Edited Draft Name');
  });

  it('returns to the policy list when Preview Impact is triggered from PolicyList', async () => {
    mockPost.mockResolvedValue({
      data: {
        totalUsers: 10,
        matchedCount: 4,
        matchPercentage: 40,
        matchedUsers: [],
        actionsBySystem: { 'entra-id': 1 },
        totalOperations: 4,
      },
    });
    const user = userEvent.setup();
    renderWithProviders(<PolicyEngineStudio />);

    await screen.findByText('Existing Policy');
    await user.click(screen.getByRole('button', { name: 'More actions' }));
    await user.click(await screen.findByText('Preview Impact'));

    const backBtn = await screen.findByRole('button', { name: /Back to Policies/i });
    await user.click(backBtn);

    expect(await screen.findByRole('button', { name: /New Policy/i })).toBeInTheDocument();
  });

  it('locks Confirm and Save until save mutation completes so double-clicks submit once', async () => {
    let resolveSave: ((value: unknown) => void) | undefined;
    mockPost.mockResolvedValue({
      data: {
        totalUsers: 10,
        matchedCount: 4,
        matchPercentage: 40,
        matchedUsers: [],
        actionsBySystem: { 'entra-id': 1 },
        totalOperations: 4,
      },
    });
    mockPatch.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveSave = resolve;
        }),
    );

    const user = userEvent.setup();
    renderWithProviders(<PolicyEngineStudio />);

    await screen.findByText('Existing Policy');
    await user.click(screen.getByText('Existing Policy'));
    fireEvent.change(await screen.findByLabelText('Policy name'), {
      target: { value: 'Existing Policy v2' },
    });

    await user.click(screen.getByRole('button', { name: /Save Changes/i }));
    const confirmBtn = await screen.findByRole('button', { name: /Confirm and Save/i });
    await user.click(confirmBtn);
    await user.click(confirmBtn);

    expect(mockPatch).toHaveBeenCalledTimes(1);

    resolveSave?.({ data: { ...EXISTING_POLICY, name: 'Existing Policy v2' } });
    await waitFor(() =>
      expect(screen.getByRole('button', { name: /New Policy/i })).toBeInTheDocument(),
    );
  });

  it('surfaces backend error copy instead of generic network failure when simulation fails', async () => {
    mockPost.mockRejectedValue({
      response: { status: 403, data: { message: 'Policy simulation forbidden for role' } },
    });
    const user = userEvent.setup();
    renderWithProviders(<PolicyEngineStudio />);

    await screen.findByText('Existing Policy');
    await user.click(screen.getByRole('button', { name: 'More actions' }));
    await user.click(await screen.findByText('Preview Impact'));

    expect(await screen.findByText('Policy simulation forbidden for role')).toBeInTheDocument();
    expect(screen.queryByText('Could not reach the backend.')).not.toBeInTheDocument();
  });

  it('opens PolicyEditor linked to the bundle when clicking Apply on Role Bundles', async () => {
    const user = userEvent.setup();
    renderWithProviders(<PolicyEngineStudio />);

    await screen.findByText('Existing Policy');
    await user.click(screen.getByText('Role Bundles'));

    const applyBtn = await screen.findByRole('button', { name: /Apply/i });
    await user.click(applyBtn);

    expect(await screen.findByLabelText('Policy name')).toBeInTheDocument();
    expect(screen.getByText(/Linked bundle: Standard Employee/i)).toBeInTheDocument();
  });

  it('counts simulated actions per user when a policy links a roleBundleId', async () => {
    const bundlePolicy: Policy = {
      ...EXISTING_POLICY,
      id: 'policy-bundle',
      name: 'Bundle Policy',
      actions: [],
      roleBundleId: 'rb-1',
    };
    mockGet.mockImplementation(async (url: string) => {
      if (url === '/api/v1/policy') return { data: [bundlePolicy] };
      if (url.endsWith('/impact')) return { data: { matchedCount: 5 } };
      if (url === '/api/v1/policy/review-exclusions/counts') return { data: { counts: [] } };
      if (url === '/api/v1/role-bundles') return { data: [BUNDLE] };
      return { data: [] };
    });
    mockPost.mockResolvedValue({
      data: {
        totalUsers: 10,
        matchedCount: 5,
        matchPercentage: 50,
        matchedUsers: [],
        actionsBySystem: { 'entra-id': 2 },
        totalOperations: 10,
      },
    });

    const user = userEvent.setup();
    renderWithProviders(<PolicyEngineStudio />);

    await screen.findByText('Bundle Policy');
    await user.click(screen.getByRole('button', { name: 'More actions' }));
    await user.click(await screen.findByText('Preview Impact'));

    await screen.findByText('Actions per User');
    const statCard = screen.getByText('Actions per User').closest('.ant-statistic') as HTMLElement;
    expect(statCard).toHaveTextContent('2');
  });
});
