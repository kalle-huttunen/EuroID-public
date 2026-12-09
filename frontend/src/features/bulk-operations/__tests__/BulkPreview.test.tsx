import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { BulkPreview } from '../BulkPreview';

vi.mock('../../../auth/usePermission', () => ({ usePermission: () => true }));

const parsedCsv = {
  headers: ['firstName', 'lastName', 'email', 'sourceSystem', 'sourceUserId'],
  rows: [
    ['Ada', 'Lovelace', 'ada@example.com', 'csv', 'u1'],
    ['Grace', '', 'grace@example.com', 'csv', 'u2'],
  ],
  raw: '',
};
const mapping = Object.fromEntries(parsedCsv.headers.map((h) => [h, h]));

const renderPreview = (onExecute: () => Promise<void>, csv = parsedCsv, map = mapping) =>
  render(
    <BulkPreview
      parsedCsv={csv}
      mapping={map}
      operationType="CREATE"
      targetSystems={['Microsoft Entra ID']}
      dryRun={false}
      continueOnError
      batchSize={10}
      requireApprovalForDeletes
      onDryRunChange={vi.fn()}
      onContinueOnErrorChange={vi.fn()}
      onBatchSizeChange={vi.fn()}
      onRequireApprovalChange={vi.fn()}
      onExecute={onExecute}
    />,
  );

// Hunt 2026-11-25 08 F4 + P4-22 confirmation gate: Execute opens confirmation and starts once
describe('BulkPreview Execute', () => {
  it('confirms execution and starts the batch once however often confirm is clicked while pending', async () => {
    let finish: () => void = () => undefined;
    const onExecute = vi.fn(() => new Promise<void>((resolve) => (finish = resolve)));
    renderPreview(onExecute);

    await userEvent.click(screen.getByRole('button', { name: /execute/i }));
    const dialog = await screen.findByRole('dialog');
    const confirm = within(dialog).getByRole('button', { name: /start batch/i });
    fireEvent.click(confirm);
    fireEvent.click(confirm);
    fireEvent.click(confirm);

    expect(onExecute).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(screen.getByRole('button', { name: /execute/i })).toBeDisabled());
    finish();
    await waitFor(() => expect(screen.getByRole('button', { name: /execute/i })).toBeEnabled());
  });

  // Hunt 2026-11-25 08 F9: a row missing a required field was dropped without a word
  it('says how many rows it leaves out for a missing required field', () => {
    renderPreview(vi.fn().mockResolvedValue(undefined));

    expect(screen.getByText(/1 row left out: a required field is empty/)).toBeInTheDocument();
  });

  it('rejects rows with invalid email or status and labels batch settings controls (P4-22, P4-27)', () => {
    const csvWithInvalid = {
      headers: ['firstName', 'lastName', 'email', 'sourceSystem', 'sourceUserId', 'status'],
      rows: [
        ['Ada', 'Lovelace', 'not-an-email', 'csv', 'u1', 'ACTIVE'],
        ['Alan', 'Turing', 'alan@example.com', 'csv', 'u2', 'INVALID_STATUS'],
        ['Grace', 'Hopper', 'grace@example.com', 'csv', 'u3', 'ACTIVE'],
      ],
      raw: '',
    };
    const fullMap = Object.fromEntries(csvWithInvalid.headers.map((h) => [h, h]));
    renderPreview(vi.fn().mockResolvedValue(undefined), csvWithInvalid, fullMap);

    expect(screen.getByText(/2 rows skipped due to invalid email or status/i)).toBeInTheDocument();
    expect(screen.getByRole('switch', { name: 'Dry run' })).toBeInTheDocument();
    expect(screen.getByRole('switch', { name: 'Continue on error' })).toBeInTheDocument();
    expect(
      screen.getByRole('switch', { name: 'Require approval for deletes' }),
    ).toBeInTheDocument();
    expect(screen.getByRole('combobox', { name: 'Batch size' })).toBeInTheDocument();
  });
});
