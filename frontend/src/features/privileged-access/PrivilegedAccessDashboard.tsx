/**
 * Privileged Access Dashboard — list all admin accounts across identities
 */
import React, { useEffect } from 'react';
import { Table, Typography, Skeleton, Space, Tag, Button } from 'antd';
import { ReloadOutlined } from '@ant-design/icons';
import { EmptyState } from '../../components/common/EmptyState';
import { useAllAdminAccounts, type AdminAccountRow } from '@api/privileged-access-api';
import { AdminSessionTags } from './admin-session';
import {
  canActivate,
  canDeactivate,
  useAdminSessionActions,
  useMayRunAdminSession,
} from './admin-session-actions';
import type { ColumnsType } from 'antd/es/table';
import { PageContainer, PageHeader } from '@shared/PageHeader';
import { ErrorState } from '@shared/ErrorState';

const { Text } = Typography;

export const PrivilegedAccessDashboard: React.FC = () => {
  const {
    data: adminAccounts,
    isLoading,
    isFetching,
    isError,
    error,
    refetch,
  } = useAllAdminAccounts();
  const { handleActivate, confirmDeactivate, pendingIds } = useAdminSessionActions();
  const mayRunSession = useMayRunAdminSession();

  const refetchedExpiriesRef = React.useRef<Set<string>>(new Set());

  useEffect(() => {
    if (!adminAccounts?.length) return;
    const now = Date.now();
    let nextMs = Infinity;
    for (const row of adminAccounts) {
      if (row.status !== 'ACTIVE' || !row.expiresAt) continue;
      const expiryKey = `${row.adminIdentityId}:${row.expiresAt}`;
      if (refetchedExpiriesRef.current.has(expiryKey)) continue;
      const exp = Date.parse(row.expiresAt);
      if (!Number.isNaN(exp)) {
        nextMs = Math.min(nextMs, Math.max(250, exp - now + 250));
      }
    }
    if (!Number.isFinite(nextMs) || nextMs > 2_147_483_647) return;
    const timer = setTimeout(() => {
      const firedAt = Date.now();
      for (const row of adminAccounts) {
        if (row.status === 'ACTIVE' && row.expiresAt && Date.parse(row.expiresAt) <= firedAt) {
          refetchedExpiriesRef.current.add(`${row.adminIdentityId}:${row.expiresAt}`);
        }
      }
      void refetch();
    }, nextMs);
    return () => clearTimeout(timer);
  }, [adminAccounts, refetch]);

  const columns: ColumnsType<AdminAccountRow> = [
    {
      title: 'Admin UPN',
      dataIndex: 'adminEmail',
      key: 'adminEmail',
      render: (email: string) => (
        <Text strong copyable className="mono">
          {email}
        </Text>
      ),
    },
    {
      title: 'Parent Identity',
      dataIndex: 'parentEmail',
      key: 'parentEmail',
    },
    {
      title: 'Tier',
      dataIndex: 'adminTier',
      key: 'adminTier',
      render: (tier: string) => (
        <Tag color={tier === 'TIER_0' ? 'red' : tier === 'TIER_1' ? 'orange' : 'blue'}>{tier}</Tag>
      ),
    },
    {
      title: 'Session',
      dataIndex: 'status',
      key: 'status',
      render: (_: string, record: AdminAccountRow) => (
        <Space size={4} wrap>
          <AdminSessionTags session={record} />
          {record.parentDeleted && <Tag color="red">Parent identity deleted</Tag>}
        </Space>
      ),
    },
    {
      title: 'Actions',
      key: 'actions',
      render: (_: unknown, record: AdminAccountRow) =>
        !mayRunSession(record.parentEmail) ? null : (
          <Space>
            {/* The API refuses to activate the account of a deleted identity */}
            {canActivate(record.status) && !record.parentDeleted && (
              <Button
                type="link"
                size="small"
                onClick={() => handleActivate(record.adminIdentityId)}
                loading={pendingIds.has(record.adminIdentityId)}
                disabled={pendingIds.has(record.adminIdentityId)}
              >
                Activate
              </Button>
            )}
            {canDeactivate(record.status) && (
              <Button
                type="link"
                size="small"
                danger
                onClick={() => confirmDeactivate(record.adminIdentityId, record.adminEmail)}
                loading={pendingIds.has(record.adminIdentityId)}
                disabled={pendingIds.has(record.adminIdentityId)}
              >
                Deactivate
              </Button>
            )}
          </Space>
        ),
    },
  ];

  return (
    <PageContainer>
      <PageHeader
        title="Privileged access"
        subtitle="Admin identities linked to privileged roles, kept separate from daily-driver accounts. Their accounts stay disabled in the target systems until a session activates them, for the tier's maximum session length."
        actions={
          <Button icon={<ReloadOutlined />} onClick={() => void refetch()} loading={isFetching}>
            Refresh
          </Button>
        }
      />
      {isLoading ? (
        <Skeleton active paragraph={{ rows: 8 }} />
      ) : isError || !adminAccounts ? (
        <ErrorState title="Could not load admin accounts" error={error} onRetry={() => refetch()} />
      ) : (
        <Table<AdminAccountRow>
          aria-label="Admin accounts"
          rowKey="adminIdentityId"
          dataSource={adminAccounts}
          columns={columns}
          scroll={{ x: 'max-content' }}
          pagination={{ pageSize: 20 }}
          locale={{
            emptyText: (
              <EmptyState
                title="No admin accounts yet"
                description="Link admin accounts to identities to enable privileged access management."
              />
            ),
          }}
        />
      )}
    </PageContainer>
  );
};
