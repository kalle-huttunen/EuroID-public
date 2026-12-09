import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Form } from 'antd';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ConfigProvider, App as AntdApp } from 'antd';
import { AuthContext } from '../../../auth/auth-context';
import { mockAuthValue, renderWithProviders } from '../../../test/test-utils';
import { PiiInput } from '@shared/PiiField';
import { DriftTab } from '../components/DriftTab';
import { UserProfileTab } from '../components/UserProfileTab';
import { UserTimeline } from '../components/UserTimeline';
import { TimeTravelSlider } from '../components/TimeTravelSlider';
import { CreateUserModal } from '../CreateUserModal';
import { identityKeys } from '@api/identity-api';
import { UserStatus, type IStandardUser } from '../../../interfaces';

let mockIsOperator = true;
vi.mock('../../../auth/usePermission', () => ({
  usePermission: (role: string) => (role === 'viewer' ? true : mockIsOperator),
}));

const mockGet = vi.fn();
const mockPost = vi.fn();
vi.mock('@api/data', () => ({
  axiosInstance: {
    get: (...args: unknown[]) => mockGet(...args),
    post: (...args: unknown[]) => mockPost(...args),
  },
}));

const baseUser: IStandardUser = {
  _id: 'u-1',
  email: 'ada@corp.example',
  firstName: 'Ada',
  lastName: 'Lovelace',
  status: UserStatus.ACTIVE,
  sourceSystem: 'Manual',
  jobTitle: 'Architect',
};

describe('User detail & modal components (B3)', { timeout: 20_000 }, () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockIsOperator = true;
    mockGet.mockResolvedValue({ data: [] });
  });

  it('resets PiiInput edited state when resetKey increments (P2-09)', async () => {
    mockPost.mockResolvedValue({ data: { value: '+358401234567' } });
    const user = userEvent.setup();
    const Wrapper = ({ resetKey }: { resetKey: number }) => (
      <PiiInput
        value="+358 •• ••• 4567"
        label="Mobile Phone"
        identityId="u-1"
        field="mobilePhone"
        resetKey={resetKey}
      />
    );
    const { rerender } = renderWithProviders(<Wrapper resetKey={0} />);

    await user.click(screen.getByRole('button', { name: 'Reveal Mobile Phone' }));
    const input = await screen.findByLabelText('Mobile Phone');
    await user.clear(input);
    await user.type(input, '+358509999999');
    await user.click(screen.getByRole('button', { name: 'Hide Mobile Phone' }));
    expect(screen.getByText('•••••••• (edited)')).toBeInTheDocument();

    rerender(<Wrapper resetKey={1} />);
    await waitFor(() => expect(screen.queryByText('•••••••• (edited)')).toBeNull());
    expect(screen.getByText('+358 •• ••• 4567')).toBeInTheDocument();
  });

  it('gates DriftTab Fix and UserProfileTab mutations for viewer, and renders DriftTab ErrorState (P2-12, P2-20)', async () => {
    mockIsOperator = false;
    mockGet.mockImplementation((url: string) => {
      if (url.includes('/reconciliation/drifts')) {
        return Promise.resolve({
          data: {
            success: true,
            drifts: [
              {
                _id: 'd-1',
                id: 'd-1',
                field: 'jobTitle',
                hubValue: 'Architect',
                targetValue: 'Old',
                targetSystem: 'entra-id',
                type: 'VALUE_MISMATCH',
                severity: 'HIGH',
                detectedAt: new Date().toISOString(),
                autoCorrectEligible: true,
              },
            ],
            total: 1,
            page: 1,
            limit: 50,
            totalPages: 1,
          },
        });
      }
      return Promise.resolve({ data: { fields: {} } });
    });

    renderWithProviders(<DriftTab identityId="u-1" />);
    expect(await screen.findByText('Architect')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Fix/ })).toBeNull();

    const ProfileWrap = () => {
      const [form] = Form.useForm();
      return (
        <UserProfileTab
          user={
            {
              ...baseUser,
              metadata: {
                correlationConflict: true,
                conflictDetails: {
                  matchedBy: 'email',
                  existingSnapshot: { firstName: 'Ada', lastName: 'Lovelace' },
                  incomingSnapshot: { firstName: 'Ada', lastName: 'L.' },
                },
              },
            } as never
          }
          form={form}
          identityId="u-1"
          identityData={null}
          showSyncWarning={false}
          changedFields={[]}
          onFieldsChange={vi.fn()}
        />
      );
    };
    renderWithProviders(<ProfileWrap />);
    expect(await screen.findByText('Identity Correlation Conflict')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Merge/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /Split/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /Dismiss/ })).toBeNull();

    mockGet.mockRejectedValueOnce(new Error('500 Drift API down'));
    renderWithProviders(<DriftTab identityId="u-1" />);
    expect(await screen.findByText(/Drifts could not be loaded/)).toBeInTheDocument();
    expect(screen.queryByText('Identity in sync')).toBeNull();
  });

  it('UserTimeline uses TanStack Query under identityKeys, shows ErrorState, and resets on DatePicker clear (P2-19, P2-25)', async () => {
    mockGet.mockRejectedValueOnce(new Error('Timeline failed'));
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: 0 } },
    });
    render(
      <QueryClientProvider client={qc}>
        <AuthContext.Provider value={mockAuthValue}>
          <ConfigProvider>
            <AntdApp>
              <UserTimeline userId="u-timeline-1" />
            </AntdApp>
          </ConfigProvider>
        </AuthContext.Provider>
      </QueryClientProvider>,
    );

    expect(await screen.findByText(/Timeline could not be loaded/)).toBeInTheDocument();
    expect(screen.queryByText('No events recorded yet.')).toBeNull();

    mockGet.mockResolvedValue({
      data: [
        {
          id: 'evt-1',
          type: 'USER_CREATED',
          title: 'Identity Created',
          timestamp: '2026-12-01T10:00:00.000Z',
          actor: 'admin',
          severity: 'info',
        },
      ],
    });
    await qc.invalidateQueries({ queryKey: identityKeys.all() });

    expect(await screen.findByText('Identity Created')).toBeInTheDocument();
    expect(screen.getByLabelText('Search timeline events')).toBeInTheDocument();
  });

  it('TimeTravelSlider clears date back to null when DatePicker clear is triggered (P2-19)', async () => {
    const onDateChange = vi.fn();
    const user = userEvent.setup();
    renderWithProviders(<TimeTravelSlider events={[]} onDateChange={onDateChange} />);

    const clearBtn = document.querySelector('.ant-picker-clear') as HTMLElement;
    expect(clearBtn).toBeTruthy();
    await user.click(clearBtn);
    expect(onDateChange).toHaveBeenCalledWith(null);
  });

  it('CreateUserModal warns when workflow did not trigger, omits Tenant ID field, and refreshes UUID per open (P2-16, P2-24)', async () => {
    const user = userEvent.setup();
    mockPost.mockResolvedValue({
      data: {
        user: { _id: 'new-1' },
        workflow: { triggered: false, error: 'Missing entitlement' },
      },
    });
    const onSuccess = vi.fn();
    const { rerender } = renderWithProviders(
      <CreateUserModal open onClose={vi.fn()} onSuccess={onSuccess} />,
    );

    expect(screen.queryByLabelText('Tenant ID')).toBeNull();
    const firstUuid = (screen.getByLabelText('Source User ID') as HTMLInputElement).value;

    await user.type(screen.getByPlaceholderText('Alice'), 'Matti');
    await user.type(screen.getByPlaceholderText('Test'), 'Meikäläinen');
    await user.type(screen.getByPlaceholderText('alice.test@company.com'), 'matti@corp.example');
    await user.click(screen.getByRole('button', { name: /Create & Run Pipeline/ }));

    expect(
      await screen.findByText(/User created, but workflow did not start: Missing entitlement/),
    ).toBeInTheDocument();

    rerender(<CreateUserModal open={false} onClose={vi.fn()} onSuccess={onSuccess} />);
    rerender(<CreateUserModal open onClose={vi.fn()} onSuccess={onSuccess} />);
    const secondUuid = (screen.getByLabelText('Source User ID') as HTMLInputElement).value;
    expect(secondUuid).not.toBe(firstUuid);
  });
});
