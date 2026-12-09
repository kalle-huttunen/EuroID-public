import { describe, it, expect, vi, beforeEach } from 'vitest';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { renderWithProviders } from '../../../test/test-utils';
import { BulkOperations } from '../BulkOperations';

const get = vi.fn();
const post = vi.fn();
vi.mock('@api/data', () => ({
  axiosInstance: {
    get: (...args: unknown[]) => get(...args),
    post: (...args: unknown[]) => post(...args),
  },
}));

vi.mock('../../../auth/usePermission', () => ({ usePermission: () => true }));

describe('BulkOperations wizard, active handoff, and guards (P4-07, P4-12, P4-22)', () => {
  beforeEach(() => {
    get.mockReset();
    post.mockReset();
  });

  it('opens a workflow directly from ?workflowId= and disables Back while running', async () => {
    get.mockImplementation(async (url: string) => {
      if (url.includes('/active')) return { data: { workflows: [] } };
      if (url.includes('/status/')) {
        return {
          data: {
            status: 'RUNNING',
            currentPhase: 'AWAITING_DELETE_APPROVAL',
            triggeredBy: 'alice@corp.example',
            progress: { currentOperation: 1, totalOperations: 2, percentComplete: 50 },
          },
        };
      }
      return { data: { results: [] } };
    });

    renderWithProviders(<BulkOperations />, {
      initialRoute: '/bulk-operations?workflowId=t-dev-bulk-handoff-1',
    });

    expect(await screen.findByText(/AWAITING_DELETE_APPROVAL/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Back' })).toBeDisabled();
  });

  it('shows active awaiting-approval batches banner from GET /bulk-provisioning/active', async () => {
    get.mockImplementation(async (url: string) => {
      if (url.includes('/active')) {
        return {
          data: {
            workflows: [
              {
                workflowId: 't-dev-bulk-active-1',
                triggeredBy: 'alice@corp.example',
                awaitingApproval: true,
                currentPhase: 'AWAITING_DELETE_APPROVAL',
              },
            ],
          },
        };
      }
      if (url.includes('/status/')) {
        return {
          data: {
            status: 'RUNNING',
            currentPhase: 'AWAITING_DELETE_APPROVAL',
            triggeredBy: 'alice@corp.example',
            progress: { currentOperation: 1, totalOperations: 2, percentComplete: 50 },
          },
        };
      }
      return { data: { results: [] } };
    });

    renderWithProviders(<BulkOperations />);

    expect(await screen.findByText(/t-dev-bulk-active-1/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: /open batch/i }));
    await waitFor(() => expect(screen.getByText(/AWAITING_DELETE_APPROVAL/)).toBeInTheDocument());
  });

  it('resets mapping on new CSV upload and requires mapped required fields and target systems before Next', async () => {
    get.mockResolvedValue({ data: { workflows: [] } });
    const { container } = renderWithProviders(<BulkOperations />);
    const fileInput = container.querySelector('input[type="file"]') as HTMLInputElement;
    const csv1 = new File(['email\na@b.com'], 'one.csv', { type: 'text/csv' });
    await userEvent.upload(fileInput, csv1);

    await userEvent.click(await screen.findByRole('button', { name: 'Next' }));
    expect(screen.getByRole('button', { name: 'Next' })).toBeDisabled();

    // Upload a fresh CSV in step 0 should clear earlier partial mappings
    await userEvent.click(screen.getByRole('button', { name: 'Back' }));
    const csv2 = new File(['customCol\nx'], 'two.csv', { type: 'text/csv' });
    await userEvent.upload(container.querySelector('input[type="file"]') as HTMLInputElement, csv2);
    await userEvent.click(await screen.findByRole('button', { name: 'Next' }));
    expect(screen.getByRole('button', { name: 'Next' })).toBeDisabled();
  });
});
