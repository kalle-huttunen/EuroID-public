/**
 * Access baselines a migration backfilled, on the HR movers tab. Migration
 * 20261129000000-access-baseline-backfill recorded a baseline from the profile of that day for
 * identities that had none; nothing compared their accounts with it. A policy-admin starts the
 * check (it reads the accounts and changes nothing), then reviews each identity whose account
 * holds access an active policy grants to somebody and this profile does not, and decides what
 * to remove (BaselineReviewModal). Hidden while no baseline awaits the check, and for a user
 * below policy-admin, whom every route of the check refuses: no request is made for them.
 */
import React, { useState } from 'react';
import { Alert, App, Button, Card, Flex, Modal, Space, Table, Tag, Typography } from 'antd';
import type { ColumnsType } from 'antd/es/table';
import { SafetyCertificateOutlined, SearchOutlined } from '@ant-design/icons';
import dayjs from 'dayjs';
import { useBaselineVerification, useStartBaselineCheck } from '@api/baseline-verification-api';
import { usePermission } from '../../auth/usePermission';
import type { IBaselineVerificationItem } from '../../interfaces';
import { apiErrorMessage } from '../dead-letter/dead-letter-labels';
import { BaselineReviewModal } from './BaselineReviewModal';
import {
  BASELINE_STATUS_LABEL,
  BASELINE_STATUS_TAG,
  findingKey,
  findingLabel,
  isKept,
  openFindings,
} from './baseline-labels';

const { Text, Paragraph } = Typography;

function columns(
  onReview: (item: IBaselineVerificationItem) => void,
): ColumnsType<IBaselineVerificationItem> {
  return [
    {
      title: 'Identity',
      key: 'identity',
      render: (_: unknown, item) => (
        <Space direction="vertical" size={0}>
          <Text>{item.displayName}</Text>
          {item.email && <Text type="secondary">{item.email}</Text>}
        </Space>
      ),
    },
    {
      title: 'Status',
      key: 'status',
      render: (_: unknown, item) => (
        <Tag color={BASELINE_STATUS_TAG[item.status]}>{BASELINE_STATUS_LABEL[item.status]}</Tag>
      ),
    },
    {
      title: 'Holds beyond its profile',
      key: 'findings',
      render: (_: unknown, item) => (
        <Space size={4} wrap>
          {(item.findings ?? []).map((f) => (
            <Tag key={findingKey(f)}>
              {findingLabel(f)}
              {f.sourcePolicy ? ` from ${f.sourcePolicy}` : ''}
              {isKept(item, f) ? ', kept' : ''}
            </Tag>
          ))}
        </Space>
      ),
    },
    {
      title: 'Could not be read',
      key: 'unchecked',
      render: (_: unknown, item) => (
        <Space direction="vertical" size={0}>
          {item.status === 'skipped' && item.reason && <Text type="secondary">{item.reason}</Text>}
          {(item.unchecked ?? []).map((u) => (
            <Text key={`${u.system}|${u.reason}`} type="danger">
              {u.reason}
            </Text>
          ))}
        </Space>
      ),
    },
    {
      title: 'Last check',
      key: 'checkedAt',
      render: (_: unknown, item) => dayjs(item.checkedAt).format('YYYY-MM-DD HH:mm'),
    },
    {
      title: '',
      key: 'action',
      render: (_: unknown, item) =>
        item.status === 'pending-review' && openFindings(item).length > 0 ? (
          <Button size="small" onClick={() => onReview(item)}>
            Review
          </Button>
        ) : null,
    },
  ];
}

export const BaselineVerification: React.FC = () => {
  const { message } = App.useApp();
  // Every route of the check requires policy-admin: below it, ask nothing and show nothing
  const isPolicyAdmin = usePermission('policy-admin');
  const overview = useBaselineVerification({ enabled: isPolicyAdmin });
  const { data } = overview;
  const start = useStartBaselineCheck();
  const [confirming, setConfirming] = useState(false);
  const [reviewing, setReviewing] = useState<IBaselineVerificationItem | null>(null);

  if (!isPolicyAdmin) return null;
  if (overview.isError) {
    return (
      <Alert
        type="error"
        showIcon
        message="The access baselines from the migration could not be loaded"
        description={apiErrorMessage(overview.error, 'Try again in a moment.')}
        action={
          <Button
            size="small"
            loading={overview.isFetching}
            onClick={() => void overview.refetch()}
          >
            Retry
          </Button>
        }
      />
    );
  }
  const unverified = typeof data?.unverified === 'number' ? data.unverified : 0;
  const items = Array.isArray(data?.items) ? data.items : [];
  if (unverified === 0 && items.length === 0) return null;
  const running = data?.running === true;
  const counts = data?.counts ?? {};
  // A check has recorded something for an identity that still waits (the table's records)
  const checked =
    items.length > 0 ||
    Object.entries(counts).some(([status, n]) => status !== 'verified' && (n ?? 0) > 0);

  const startCheck = async () => {
    try {
      await start.mutateAsync();
      message.success('Check started. The list fills in as accounts are read.');
      setConfirming(false);
    } catch (err) {
      message.error(apiErrorMessage(err, 'Check not started'));
    }
  };

  return (
    <Card
      styles={{ title: { whiteSpace: 'normal' } }}
      title={
        <Flex wrap gap={8} align="center" justify="space-between">
          <Space size={8}>
            <SafetyCertificateOutlined aria-hidden />
            <span>Access baselines from the migration</span>
          </Space>
          <Button
            type="primary"
            icon={<SearchOutlined />}
            disabled={running}
            onClick={() => setConfirming(true)}
          >
            Check accounts
          </Button>
        </Flex>
      }
    >
      <Space direction="vertical" size={12} style={{ width: '100%' }}>
        <Paragraph style={{ margin: 0 }}>
          {checked
            ? `${unverified} identities have an access baseline that a migration recorded from the profile of that day and that no check has verified yet. The table shows what the last check found for each identity it read.`
            : `${unverified} identities have an access baseline that a migration recorded from the profile of that day. EuroID has not compared their accounts with it yet.`}
        </Paragraph>
        {running && (
          <Alert
            type="info"
            showIcon
            message="The check is running. The list fills in as accounts are read."
          />
        )}
        <Text type="secondary">
          Waiting for a decision: {counts['pending-review'] ?? 0} · Could not be read:{' '}
          {counts.incomplete ?? 0} · Not checked: {counts.skipped ?? 0}
        </Text>
        {(counts.incomplete ?? 0) > 0 && (
          <Text type="secondary">
            Could not be read: a target system did not answer, or a policy names an entitlement in a
            way EuroID cannot compare with what the target answers (a directory role by its name, a
            license by anything other than its SKU part number, an AD group by anything other than
            its distinguished name, an Okta group by anything other than its group id). Such a
            baseline stays unverified; the row says why.
          </Text>
        )}
        {items.length > 0 && (
          <div style={{ overflowX: 'auto' }}>
            <Table
              rowKey="identityId"
              size="small"
              pagination={false}
              dataSource={items}
              columns={columns(setReviewing)}
            />
          </div>
        )}
      </Space>
      <Modal
        open={confirming}
        title="Check accounts"
        okText="Check accounts"
        confirmLoading={start.isPending}
        onOk={startCheck}
        onCancel={() => setConfirming(false)}
        destroyOnHidden
      >
        <Paragraph style={{ margin: 0 }}>
          {`Read the accounts of ${unverified} identities in the target systems? The check lists access that an active policy grants to somebody and this person's profile does not. It changes nothing.`}
        </Paragraph>
      </Modal>
      <BaselineReviewModal item={reviewing} onClose={() => setReviewing(null)} />
    </Card>
  );
};
