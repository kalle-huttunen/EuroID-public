import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fireEvent, screen } from '@testing-library/react';
import { GroupListView } from '../GroupListView';
import { renderWithProviders } from '../../../test/test-utils';

const mockGet = vi.fn();

vi.mock('@api/data', () => ({
  axiosInstance: {
    get: (...args: unknown[]) => mockGet(...args),
  },
}));

describe('GroupListView', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGet.mockResolvedValue({ data: { entitlements: [] } });
  });

  it('offers all target connector systems in the system filter with an aria-label', async () => {
    const { container } = renderWithProviders(<GroupListView />);

    const select = await screen.findByRole('combobox', { name: 'Filter by system' });
    fireEvent.mouseDown(select);

    const options = Array.from(
      container.ownerDocument.querySelectorAll('.ant-select-item-option'),
    ).map((opt) => opt.textContent?.trim());
    expect(options).toContain('Microsoft Entra ID');
    expect(options).toContain('Active Directory');
    expect(options).toContain('Okta Identity Cloud');
  });

  it('renders an explicit error alert instead of silent empty table when fetch fails', async () => {
    mockGet.mockRejectedValue({ response: { data: { message: 'Catalog unavailable' } } });
    renderWithProviders(<GroupListView />);

    expect(await screen.findByRole('alert')).toHaveTextContent(/Catalog unavailable/i);
  });

  it('wraps toolbar controls and enables horizontal scrolling on the table', async () => {
    const { container } = renderWithProviders(<GroupListView />);

    await screen.findByRole('combobox', { name: 'Filter by system' });
    expect(container.querySelector('.ant-space[style*="flex-wrap: wrap"]')).toBeInTheDocument();
    expect(container.querySelector('.ant-table-content')).toBeInTheDocument();
  });
});
