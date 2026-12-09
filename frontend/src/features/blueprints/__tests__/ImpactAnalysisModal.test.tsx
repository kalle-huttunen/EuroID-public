import { describe, it, expect, vi, beforeEach } from 'vitest';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { renderWithProviders } from '../../../test/test-utils';
import { ImpactAnalysisModal } from '../ImpactAnalysisModal';

const { mockGet, mockPost } = vi.hoisted(() => ({
  mockGet: vi.fn(),
  mockPost: vi.fn(),
}));

vi.mock('@api/data', () => ({
  axiosInstance: {
    get: (...args: unknown[]) => mockGet(...args),
    post: (...args: unknown[]) => mockPost(...args),
  },
}));

vi.mock('@api/constants', () => ({ API_BASE: '/api/v1' }));

describe('ImpactAnalysisModal', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGet.mockResolvedValue({ data: [] });
    mockPost.mockResolvedValue({
      data: {
        success: true,
        deltas: [],
        entraMetadata: [],
        summary: { totalUsers: 0, creates: 0, updates: 0, deletes: 0, warnings: 0 },
        risk: null,
      },
    });
  });

  it('omits users from the request payload, uses responsive modal width, and hides LIVE MODE switch', async () => {
    const user = userEvent.setup();
    renderWithProviders(
      <ImpactAnalysisModal open onClose={vi.fn()} testUsers={[]} activeConnectors={['entra-id']} />,
    );

    await screen.findByRole('dialog');
    const modal = document.querySelector('.ant-modal') as HTMLElement;
    expect(modal.style.maxWidth).toBe('95vw');
    expect(screen.queryByRole('switch')).not.toBeInTheDocument();
    expect(screen.queryByText(/LIVE MODE ACTIVE/i)).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /Run Analysis/ }));

    await waitFor(() => expect(mockPost).toHaveBeenCalled());
    const [url, payload] = mockPost.mock.calls[0];
    expect(url).toBe('/api/v1/blueprints/impact-analysis');
    expect(payload).toEqual({ connectors: ['entra-id'], dryRun: true });
    expect(payload).not.toHaveProperty('users');
  });
});
