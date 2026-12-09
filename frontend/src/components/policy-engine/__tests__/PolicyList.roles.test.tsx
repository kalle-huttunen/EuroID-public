import { describe, it, expect, vi, beforeEach } from 'vitest';
import { screen } from '@testing-library/react';
import { PolicyList } from '../PolicyList';
import { mockAuthValue, renderWithProviders } from '../../../test/test-utils';
import type { Policy } from '../types';

const mockGet = vi.fn();

vi.mock('@api/data', () => ({
  axiosInstance: {
    get: (...args: unknown[]) => mockGet(...args),
  },
}));

const SAMPLE_POLICY: Policy = {
  id: '507f1f77bcf86cd799439011',
  name: 'Baseline Access',
  description: 'Default group assignment',
  priority: 1,
  risk: 'Low',
  status: 'active',
  conditionGroups: [],
  actions: [],
};

const authWithRoles = (roles: string[]) => ({
  ...mockAuthValue,
  user: {
    ...mockAuthValue.user,
    profile: { ...mockAuthValue.user.profile, roles },
  },
});

describe('PolicyList RBAC and responsive layout', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGet.mockImplementation(async (url: string) => {
      if (url === '/api/v1/policy') return { data: [SAMPLE_POLICY] };
      if (url.endsWith('/impact')) return { data: { matchedCount: 2 } };
      return { data: { counts: [] } };
    });
  });

  it('hides Preview Impact and row mutation dropdown for operator without policy-admin', async () => {
    renderWithProviders(
      <PolicyList onEditPolicy={vi.fn()} onPreviewPolicy={vi.fn()} onCreatePolicy={vi.fn()} />,
      { authValue: authWithRoles(['operator']) },
    );

    await screen.findByText('Baseline Access');
    expect(screen.queryByRole('button', { name: 'More actions' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /New Policy/i })).not.toBeInTheDocument();
    expect(screen.queryByText('Preview Impact')).not.toBeInTheDocument();
  });

  it('renders responsive metric columns, wrapped toolbar, and accessible status filter', async () => {
    const { container } = renderWithProviders(
      <PolicyList onEditPolicy={vi.fn()} onPreviewPolicy={vi.fn()} onCreatePolicy={vi.fn()} />,
    );

    await screen.findByText('Baseline Access');
    expect(screen.getByRole('combobox', { name: 'Filter by status' })).toBeInTheDocument();
    expect(container.querySelector('.ant-col-xs-12.ant-col-sm-6')).toBeInTheDocument();
    expect(container.querySelector('.ant-space[style*="flex-wrap: wrap"]')).toBeInTheDocument();
  });
});
