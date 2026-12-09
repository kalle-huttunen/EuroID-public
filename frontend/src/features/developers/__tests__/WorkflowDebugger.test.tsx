import { describe, it, expect, vi, beforeEach } from 'vitest';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { renderWithProviders } from '../../../test/test-utils';
import { WorkflowDebugger } from '../WorkflowDebugger';
import type { IWorkflowExecution } from '../../../interfaces';

const mockGet = vi.fn();
vi.mock('@api/data', () => ({
  axiosInstance: { get: (...args: unknown[]) => mockGet(...args) },
}));

const workflows: IWorkflowExecution[] = [
  {
    workflowId: 'wf-1',
    type: 'ONBOARDING',
    status: 'COMPLETED',
    triggeredBy: 'ops@corp.example',
    targetDescription: 'Ada Lovelace',
    startedAt: '2026-12-01T10:00:00.000Z',
    durationMs: 1200,
    steps: [{ name: 'INITIALIZING', status: 'completed' }],
  },
  {
    workflowId: 'wf-2',
    type: 'OFFBOARDING',
    status: 'RUNNING',
    triggeredBy: 'hr@corp.example',
    targetDescription: 'Grace Hopper',
    startedAt: '2026-12-01T11:00:00.000Z',
    steps: [{ name: 'HR_SYNC', status: 'running' }],
  },
];

describe('WorkflowDebugger (P7-14, P7-19)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGet.mockImplementation(async (url: string) => {
      if (url.endsWith('/dev/workflows')) return { data: workflows };
      if (url.endsWith('/dev/workflows/wf-1')) {
        return {
          data: {
            found: true,
            workflow: {
              ...workflows[0],
              steps: [{ name: 'DETAILED_STEP_ONE', status: 'completed' }],
            },
          },
        };
      }
      if (url.endsWith('/dev/workflows/wf-2')) {
        return {
          data: {
            found: true,
            workflow: {
              ...workflows[1],
              steps: [{ name: 'DETAILED_STEP_TWO', status: 'running' }],
            },
          },
        };
      }
      return { data: [] };
    });
  });

  it('loads workflow detail from GET /dev/workflows/:workflowId and activates card on keyboard Enter', async () => {
    const user = userEvent.setup();
    renderWithProviders(<WorkflowDebugger />);

    expect(await screen.findByText('DETAILED_STEP_ONE')).toBeInTheDocument();

    const secondCard = screen.getByRole('button', { name: /wf-2/ });
    secondCard.focus();
    await user.keyboard('{Enter}');

    await waitFor(() =>
      expect(mockGet).toHaveBeenCalledWith(expect.stringMatching(/\/dev\/workflows\/wf-2$/)),
    );
    expect(await screen.findByText('DETAILED_STEP_TWO')).toBeInTheDocument();
  });

  it('renders ErrorState when API responds with 403 or 500 instead of empty list', async () => {
    mockGet.mockRejectedValue(Object.assign(new Error('Forbidden'), { response: { status: 403 } }));
    renderWithProviders(<WorkflowDebugger />);

    expect(await screen.findByText(/Workflows could not be loaded/i)).toBeInTheDocument();
  });
});
