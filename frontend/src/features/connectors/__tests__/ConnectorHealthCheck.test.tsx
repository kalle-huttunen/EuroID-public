/**
 * Test Connection where a connector's settings are edited (the Design studio's source and target
 * drawers): shown for a connector whose manifest (GET /connectors/available) declares
 * healthCheck, it calls POST /connectors/:name/health-check with no config, so the API checks the
 * saved settings, and shows the answer: healthy with its message, or the error. Several
 * connectors' checks only read the saved settings, so unsaved changes in the form are named.
 * Entra ID's check tests the values typed in the form, as AD's Test Connection does.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Form, Input } from 'antd';
import { renderWithProviders } from '../../../test/test-utils';
import { ConnectorHealthCheck } from '../ConnectorHealthCheck';

const { mockGet, mockPost, saved } = vi.hoisted(() => ({
  mockGet: vi.fn(),
  mockPost: vi.fn(),
  saved: { config: {} as Record<string, string> },
}));

vi.mock('@api/data', () => ({
  axiosInstance: {
    get: (...args: unknown[]) => mockGet(...args),
    post: (...args: unknown[]) => mockPost(...args),
  },
}));

vi.mock('@api/constants', () => ({ API_BASE: '/api/v1' }));

vi.mock('@stores/connector-store', () => ({
  useConnectorStore: () => ({
    getConfig: (name: string) => ({ connectorName: name, config: saved.config, installedAt: '' }),
  }),
}));

const MANIFESTS = [
  { id: 'json-api-hr', name: 'JSON API HR', capabilities: ['ingest', 'healthCheck'] },
  { id: 'legacy-feed', name: 'Legacy feed', capabilities: ['ingest'] },
  { id: 'entra-id', name: 'Microsoft Entra ID', capabilities: ['provision', 'healthCheck'] },
  { id: 'okta', name: 'Okta', capabilities: ['provision', 'healthCheck'] },
];

const SECRET_MASK = '••••••••';

/** The Entra ID drawer's connection fields, as saved (secret masked) and then edited. */
function EntraHarness() {
  const [form] = Form.useForm();
  return (
    <Form
      form={form}
      initialValues={{
        tenantId: 'contoso-tenant',
        clientId: 'euroid-app',
        clientSecret: SECRET_MASK,
        syncIntervalHours: '0',
        nested: { ignored: true },
      }}
    >
      <Form.Item name="tenantId" label="Tenant ID">
        <Input />
      </Form.Item>
      <Form.Item name="clientId" label="Client ID">
        <Input />
      </Form.Item>
      <Form.Item name="clientSecret" label="Client Secret">
        <Input />
      </Form.Item>
      <Form.Item name="syncIntervalHours" label="Sync">
        <Input />
      </Form.Item>
      <ConnectorHealthCheck connectorId="entra-id" form={form} />
    </Form>
  );
}

/** The check inside a form holding `values`, as a drawer renders it. */
function Harness({ connectorId, values }: { connectorId: string; values: Record<string, string> }) {
  const [form] = Form.useForm();
  return (
    <Form form={form} initialValues={values}>
      <Form.Item name="url" label="Endpoint URL">
        <Input />
      </Form.Item>
      <ConnectorHealthCheck connectorId={connectorId} form={form} />
    </Form>
  );
}

const renderCheck = (connectorId = 'json-api-hr', values = { url: 'https://hr.example/api' }) =>
  renderWithProviders(<Harness connectorId={connectorId} values={values} />);

describe('ConnectorHealthCheck', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    saved.config = { url: 'https://hr.example/api' };
    mockGet.mockImplementation(async (url: string) =>
      url === '/api/v1/connectors/available' ? { data: MANIFESTS } : { data: {} },
    );
  });

  it('passes current form config to health-check for HR sources and shows a healthy answer with its message', async () => {
    mockPost.mockResolvedValueOnce({
      data: { healthy: true, connected: true, message: 'The endpoint answered with 12 records' },
    });
    renderCheck();

    await userEvent.click(await screen.findByRole('button', { name: /Test Connection/ }));

    expect(mockPost).toHaveBeenCalledWith('/api/v1/connectors/json-api-hr/health-check', {
      config: { url: 'https://hr.example/api' },
    });
    expect(await screen.findByText('Connection healthy')).toBeInTheDocument();
    expect(
      (await screen.findAllByText('The endpoint answered with 12 records')).length,
    ).toBeGreaterThan(0);
  });

  it('shows the error of an unhealthy answer, and stops spinning', async () => {
    mockPost.mockResolvedValueOnce({
      data: { healthy: false, connected: false, error: 'The endpoint answered HTTP 401' },
    });
    renderCheck();
    const button = await screen.findByRole('button', { name: /Test Connection/ });

    await userEvent.click(button);

    expect(await screen.findByText('Connection failed')).toBeInTheDocument();
    expect((await screen.findAllByText('The endpoint answered HTTP 401')).length).toBeGreaterThan(
      0,
    );
    expect(button).not.toHaveClass('ant-btn-loading');
    expect(screen.queryByText('Connection healthy')).not.toBeInTheDocument();
  });

  it("shows the API's reason when the request fails, and stops spinning at once", async () => {
    mockPost.mockRejectedValueOnce(
      Object.assign(new Error('Request failed with status code 400'), {
        response: { status: 400, data: { message: 'Connector "json-api-hr" is not installed' } },
      }),
    );
    renderCheck();
    const button = await screen.findByRole('button', { name: /Test Connection/ });

    await userEvent.click(button);

    expect(
      (await screen.findAllByText('Connector "json-api-hr" is not installed')).length,
    ).toBeGreaterThan(0);
    expect(button).not.toHaveClass('ant-btn-loading');
    expect(screen.queryByText(/status code 400/)).not.toBeInTheDocument();
  });

  it('offers no check for a connector whose manifest declares none', async () => {
    renderCheck('legacy-feed');

    await waitFor(() => expect(mockGet).toHaveBeenCalledWith('/api/v1/connectors/available'));
    await screen.findByLabelText('Endpoint URL');
    expect(screen.queryByRole('button', { name: /Test Connection/ })).not.toBeInTheDocument();
  });

  it('says saved-only checks use the saved settings when a saved-only connector form has unsaved changes', async () => {
    renderCheck('okta', { url: 'https://hr.example/api' });
    await screen.findByRole('button', { name: /Test Connection/ });
    expect(screen.queryByText(/uses the saved settings/)).not.toBeInTheDocument();

    const url = screen.getByLabelText('Endpoint URL');
    await userEvent.clear(url);
    await userEvent.type(url, 'https://hr2.example/api');

    expect(
      await screen.findByText('The check uses the saved settings: save to test your changes.'),
    ).toBeInTheDocument();
  });

  it('does not show saved-settings warning for json-api-hr when form values change', async () => {
    renderCheck();
    await screen.findByRole('button', { name: /Test Connection/ });

    const url = screen.getByLabelText('Endpoint URL');
    await userEvent.clear(url);
    await userEvent.type(url, 'https://hr2.example/api');

    expect(screen.queryByText(/uses the saved settings/)).not.toBeInTheDocument();
  });

  describe('Entra ID', () => {
    beforeEach(() => {
      saved.config = {
        tenantId: 'contoso-tenant',
        clientId: 'euroid-app',
        clientSecret: SECRET_MASK,
      };
    });

    it('tests the values typed in the form, and names no saved settings', async () => {
      mockPost.mockResolvedValueOnce({
        data: {
          healthy: false,
          connected: false,
          error:
            'Entra ID knows no tenant with this Tenant ID: enter the Directory (tenant) ID (AADSTS90002).',
        },
      });
      renderWithProviders(<EntraHarness />);
      const tenant = await screen.findByLabelText('Tenant ID');
      await userEvent.clear(tenant);
      await userEvent.type(tenant, 'fabrikam-tenant');
      await userEvent.type(screen.getByLabelText('Client ID'), '-2');

      expect(screen.queryByText(/uses the saved settings/)).not.toBeInTheDocument();
      await userEvent.click(screen.getByRole('button', { name: /Test Connection/ }));

      expect(mockPost).toHaveBeenCalledWith('/api/v1/connectors/entra-id/health-check', {
        config: {
          tenantId: 'fabrikam-tenant',
          clientId: 'euroid-app-2',
          clientSecret: SECRET_MASK,
          syncIntervalHours: '0',
        },
      });
      expect(
        (await screen.findAllByText(/knows no tenant with this Tenant ID/)).length,
      ).toBeGreaterThan(0);
    });
  });
});
