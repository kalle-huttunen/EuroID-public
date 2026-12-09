import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Form } from 'antd';
import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { AdConnectorConfig } from '../ad.connector';
import { renderWithProviders } from '../../../../test/test-utils';

const mockGet = vi.fn();
const mockPost = vi.fn();

vi.mock('@api/data', () => ({
  axiosInstance: {
    get: (...args: unknown[]) => mockGet(...args),
    post: (...args: unknown[]) => mockPost(...args),
  },
}));

function TestHarness() {
  const [form] = Form.useForm();
  return <>{AdConnectorConfig.renderSettings(form)}</>;
}

describe('adConnector discovery error handling', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('surfaces an error message when loading or running AD group discovery fails', async () => {
    mockGet.mockRejectedValue({ response: { data: { message: 'AD catalog load failed' } } });
    mockPost.mockRejectedValue({ response: { data: { message: 'LDAPS bind refused' } } });

    const user = userEvent.setup();
    renderWithProviders(<TestHarness />);

    await user.click(await screen.findByText('Discovered Groups'));
    expect(await screen.findByText(/AD catalog load failed/i)).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /Refresh \/ Run Discovery/i }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/LDAPS bind refused/i);
  });
});
