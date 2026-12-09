/**
 * What offboarding one person removes, for the approval dialog of an IdP deactivation: the
 * linked admin accounts the offboarding offboards first, the systems their own access is in, and
 * the entitlements of their active access requests (GET /identity/:id/offboard-impact, the
 * offboarding workflow's own discovery).
 */
import React from 'react';
import { Alert, Button, Skeleton, Space, Tag, Typography } from 'antd';
import type { UseQueryResult } from '@tanstack/react-query';
import type { IOffboardImpact } from '../../interfaces';
import { apiErrorMessage } from '../dead-letter/dead-letter-labels';

const { Text } = Typography;

/** A tier's tag colour, as the Access tab and the privileged access page show it. */
function tierColor(tier?: string): string {
  return tier === 'TIER_0' ? 'red' : tier === 'TIER_1' ? 'orange' : 'blue';
}

/** `impact.data` null: the person is no longer in EuroID (404). */
export function OffboardImpactList({ impact }: { impact: UseQueryResult<IOffboardImpact | null> }) {
  // Pending: no answer yet (fetching, or waiting for the network)
  if (impact.isPending) return <Skeleton active paragraph={{ rows: 2 }} title={false} />;
  if (impact.isError) {
    return (
      <Alert
        type="error"
        showIcon
        message="What the offboarding removes could not be read"
        description={apiErrorMessage(impact.error, 'Try again in a moment.')}
        action={
          <Button size="small" loading={impact.isFetching} onClick={() => void impact.refetch()}>
            Retry
          </Button>
        }
      />
    );
  }
  if (impact.data === null || impact.data === undefined) {
    return (
      <Alert
        type="info"
        showIcon
        message="This person is no longer in EuroID: approving only closes the batch."
      />
    );
  }
  const { affectedSystems, linkedAdmins, entitlements } = impact.data;
  return (
    <Space direction="vertical" size={4} style={{ width: '100%' }}>
      {linkedAdmins.length > 0 && (
        <>
          <Text strong>Offboarding first offboards their linked admin accounts:</Text>
          <Space direction="vertical" size={2}>
            {linkedAdmins.map((admin) => (
              <Space key={admin.identityId} size={4}>
                <Tag color={tierColor(admin.adminTier)}>{admin.adminTier ?? 'Admin account'}</Tag>
                <Text code>{admin.identityId}</Text>
              </Space>
            ))}
          </Space>
        </>
      )}
      {affectedSystems.length > 0 ? (
        <>
          <Text strong>Offboarding removes their access in:</Text>
          <Space size={4} wrap>
            {affectedSystems.map((system) => (
              <Tag key={system}>{system}</Tag>
            ))}
          </Space>
        </>
      ) : (
        <Text>
          No connected system is on record for this person's own account. If no provisioning was
          ever recorded for them, offboarding tries their Entra ID account when an Entra ID
          connector is configured.
        </Text>
      )}
      <Text type="secondary">
        {entitlements.length === 1
          ? '1 requested entitlement ends with it.'
          : `${entitlements.length} requested entitlements end with it.`}
      </Text>
    </Space>
  );
}
