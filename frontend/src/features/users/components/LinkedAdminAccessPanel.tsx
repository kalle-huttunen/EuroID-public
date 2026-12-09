/**
 * "Access of the linked admin accounts" on the Access tab: per live linked admin account of the
 * person, what the policies grant its tier and what the account holds in Entra ID, AD, Okta and
 * SCIM, each row with a status read from the target (GET /identity/:id/access/admin-accounts).
 * The read makes EuroID call the target systems, so it runs only when the operator presses the
 * button; the API answers the same read until `nextReadAt`, and [Read again] waits for it.
 */
import React, { useEffect, useState } from 'react';
import { Alert, Button, Space, Table, Tag, Tooltip, Typography } from 'antd';
import { SafetyCertificateOutlined } from '@ant-design/icons';
import dayjs from 'dayjs';
import type { ColumnsType } from 'antd/es/table';
import { useLinkedAdminAccess } from '@api/privileged-access-api';
import { ErrorState } from '@shared/ErrorState';
import type {
  ILinkedAdminAccessRow,
  ILinkedAdminAccountAccess,
  LinkedAdminAccessStatus,
} from '../../../interfaces/linked-admin-access.interface';
import { adminTierColor } from '../../privileged-access/admin-tier-color';

const { Text, Paragraph } = Typography;

const STATUS: Record<LinkedAdminAccessStatus, { label: string; color: string }> = {
  held: { label: 'Held', color: 'green' },
  'not-held': { label: 'Not held', color: 'default' },
  unreadable: { label: 'Could not be read', color: 'warning' },
  'no-account': { label: 'No account', color: 'orange' },
};

const time = (iso: string) => dayjs(iso).format('YYYY-MM-DD HH:mm');

const columns: ColumnsType<ILinkedAdminAccessRow> = [
  {
    title: 'Entitlement',
    key: 'name',
    render: (_: unknown, r: ILinkedAdminAccessRow) => (
      <Space size={4} wrap>
        <Text>{r.name}</Text>
        {r.status === 'held' && r.grantedBy.length === 0 && (
          <Tag color="warning">No policy grants it</Tag>
        )}
      </Space>
    ),
  },
  { title: 'System', dataIndex: 'system', key: 'system' },
  {
    title: 'Granted by',
    key: 'grantedBy',
    render: (_: unknown, r: ILinkedAdminAccessRow) =>
      r.grantedBy.length > 0 ? r.grantedBy.join(', ') : 'None',
  },
  {
    title: 'Status',
    key: 'status',
    render: (_: unknown, r: ILinkedAdminAccessRow) => {
      const tag = <Tag color={STATUS[r.status].color}>{STATUS[r.status].label}</Tag>;
      return r.reason ? <Tooltip title={r.reason}>{tag}</Tooltip> : tag;
    },
  },
];

const AccountSection: React.FC<{ account: ILinkedAdminAccountAccess }> = ({ account }) => (
  <Space direction="vertical" size="small" style={{ width: '100%' }}>
    <Space wrap>
      <Tag color={adminTierColor(account.adminTier)}>
        {account.adminTier
          ? `${account.adminTier} admin account`
          : account.tierMissing
            ? 'Untiered admin account'
            : 'Admin account'}
      </Tag>
      <Text type="secondary" copyable>
        {account.adminIdentityId}
      </Text>
    </Space>
    {account.tierMissing && <Alert type="warning" showIcon message={account.tierMissing} />}
    {account.systems
      .filter((s) => s.outcome !== 'read')
      .map((s) => (
        <Alert
          key={s.system}
          type="warning"
          showIcon
          message={`${s.system}: ${s.reason ?? 'not read'}`}
        />
      ))}
    <Table<ILinkedAdminAccessRow>
      size="small"
      pagination={false}
      scroll={{ x: 'max-content' }}
      rowKey={(r) => `${r.system}|${r.kind}|${r.nativeId ?? r.name}`}
      dataSource={account.rows}
      columns={columns}
    />
  </Space>
);

export const LinkedAdminAccessPanel: React.FC<{ identityId: string }> = ({ identityId }) => {
  const { data, isFetching, isError, error, refetch } = useLinkedAdminAccess(identityId);
  // [Read again] turns on when the server's answer may change: re-render at nextReadAt
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!data) return undefined;
    const wait = Date.parse(data.nextReadAt) - Date.now();
    if (!(wait > 0)) return undefined;
    const timer = setTimeout(() => setNow(Date.now()), wait + 50);
    return () => clearTimeout(timer);
  }, [data]);
  const waiting = !!data && Date.parse(data.nextReadAt) > now;
  const read = () => {
    setNow(Date.now());
    void refetch();
  };

  return (
    <Space direction="vertical" size="small" style={{ width: '100%' }}>
      <Text strong>
        <SafetyCertificateOutlined /> Access of the linked admin accounts
      </Text>
      {!data && !isError && (
        <Space direction="vertical" size="small">
          <Paragraph type="secondary" style={{ marginBottom: 0 }}>
            EuroID reads the admin accounts in the target systems when you ask.
          </Paragraph>
          <Button onClick={read} loading={isFetching}>
            Read admin accounts
          </Button>
        </Space>
      )}
      {isError && (
        <ErrorState
          compact
          title="Could not read the admin accounts"
          error={error}
          onRetry={read}
        />
      )}
      {data && (
        <>
          {data.accounts.map((account) => (
            <AccountSection key={account.adminIdentityId} account={account} />
          ))}
          {data.withoutAccount.map((w) => (
            <Alert
              key={w.adminTier}
              type="info"
              showIcon
              message={`The policies grant ${w.granted.length} ${w.adminTier} entitlements, and the person has no ${w.adminTier} admin account.`}
            />
          ))}
          <Space wrap>
            <Text type="secondary">Read from the target systems at {time(data.readAt)}.</Text>
            <Tooltip
              title={waiting ? `The last read is shown until ${time(data.nextReadAt)}.` : ''}
            >
              <Button size="small" onClick={read} disabled={waiting} loading={isFetching}>
                Read again
              </Button>
            </Tooltip>
          </Space>
        </>
      )}
    </Space>
  );
};
