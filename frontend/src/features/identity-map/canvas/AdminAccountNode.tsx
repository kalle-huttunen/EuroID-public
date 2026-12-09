/**
 * AdminAccountNode — linked admin account node.
 * Displays: admin tier badge (T0/T1/T2), session status, identity reference.
 */

import React from 'react';
import { Handle, Position } from '@xyflow/react';
import type { NodeProps } from '@xyflow/react';
import { Space, Tag, Typography, theme } from 'antd';
import { CrownOutlined } from '@ant-design/icons';

const { Text } = Typography;

export interface AdminAccountNodeData {
  identityId: string;
  adminTier: string;
  status: string;
  activatedAt?: string;
  [key: string]: unknown;
}

const TIER_LABELS: Record<string, string> = {
  TIER_0: 'T0',
  TIER_1: 'T1',
  TIER_2: 'T2',
};

const TIER_TAG_COLORS: Record<string, string> = {
  TIER_0: 'error',
  TIER_1: 'warning',
  TIER_2: 'processing',
};

const SESSION_STATUS_DISPLAY: Record<string, { color: string; label: string }> = {
  ACTIVE: { color: 'success', label: 'Active' },
  ACTIVATING: { color: 'processing', label: 'Activating' },
  DEACTIVATING: { color: 'processing', label: 'Deactivating' },
};

export const AdminAccountNode: React.FC<NodeProps> = ({ data }) => {
  const { token } = theme.useToken();
  const { identityId, adminTier, status } = data as unknown as AdminAccountNodeData;

  const tierColors: Record<string, string> = {
    TIER_0: token.colorError,
    TIER_1: token.colorWarningText,
    TIER_2: token.colorPrimary,
  };
  const tierColor = tierColors[adminTier] ?? token.colorPrimary;
  const tierLabel = TIER_LABELS[adminTier] ?? adminTier;
  const sessionDisplay = SESSION_STATUS_DISPLAY[status] ?? { color: 'default', label: 'Inactive' };

  return (
    <div
      style={{
        padding: 10,
        borderRadius: 8,
        background: token.colorBgContainer,
        border: `1px dashed ${tierColor}`,
        minWidth: 150,
        textAlign: 'center',
      }}
      role="group"
      aria-label={`Admin account: ${tierLabel}`}
    >
      <Handle type="target" position={Position.Left} id="from-identity" />
      <Space direction="vertical" size={4} style={{ width: '100%' }}>
        <CrownOutlined style={{ fontSize: 18, color: tierColor }} />
        <Tag color={TIER_TAG_COLORS[adminTier] ?? 'processing'} style={{ margin: 0 }}>
          {tierLabel}
        </Tag>
        <Tag color={sessionDisplay.color}>{sessionDisplay.label}</Tag>
        <Text type="secondary" style={{ fontSize: 10 }} ellipsis={{ tooltip: identityId }}>
          {identityId.slice(0, 8)}...
        </Text>
      </Space>
    </div>
  );
};
