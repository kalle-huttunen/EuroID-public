/**
 * What a campaign's activation did not put up for review (`unreviewedAccess`), on the campaign
 * detail: per entry the person (a link to the identity page), the account (the person's own, or
 * a linked admin account of its tier), the system and the reason, and how many more there were.
 * Nothing is shown when everything was put up for review.
 */
import React from 'react';
import { Alert, Space, Table, Tag, Typography } from 'antd';
import { Link } from 'react-router-dom';
import type { ReviewCampaign } from '@api/intelligence-api';
import { identityPath } from '../users/identity-path';
import { adminTierColor } from '../privileged-access/admin-tier-color';

const { Text } = Typography;

type Entry = NonNullable<ReviewCampaign['unreviewedAccess']>[number];

export const UnreviewedAccessAlert: React.FC<{ campaign: ReviewCampaign }> = ({ campaign }) => {
  const entries = campaign.unreviewedAccess ?? [];
  if (entries.length === 0) return null;
  return (
    <Alert
      type="warning"
      showIcon
      message={`Not reviewed: ${entries.length} entries`}
      description={
        <Space direction="vertical" size="small" style={{ width: '100%' }}>
          <Table<Entry>
            size="small"
            pagination={false}
            scroll={{ x: 'max-content' }}
            rowKey={(e, i) => `${e.identityId}|${e.adminIdentityId ?? ''}|${e.system ?? ''}|${i}`}
            dataSource={entries}
            columns={[
              {
                title: 'Person',
                key: 'person',
                render: (_: unknown, e: Entry) => (
                  <Link to={identityPath(e.identityId)}>{e.identityId}</Link>
                ),
              },
              {
                title: 'Account',
                key: 'account',
                render: (_: unknown, e: Entry) =>
                  e.adminIdentityId ? (
                    <Tag color={adminTierColor(e.adminTier)}>
                      {e.adminTier ? `${e.adminTier} admin account` : 'Admin account'}
                    </Tag>
                  ) : (
                    <Text>Own account</Text>
                  ),
              },
              {
                title: 'System',
                key: 'system',
                render: (_: unknown, e: Entry) => e.system ?? 'None',
              },
              { title: 'Reason', dataIndex: 'reason', key: 'reason' },
            ]}
          />
          {campaign.unreviewedAccessMore ? (
            <Text type="secondary">and {campaign.unreviewedAccessMore} more</Text>
          ) : null}
        </Space>
      }
    />
  );
};
