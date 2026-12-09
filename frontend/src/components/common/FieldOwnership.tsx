/**
 * FieldOwnership – badge showing who owns/manages a field (HR, Connector, Manual).
 */

import { Tag, Tooltip } from 'antd';
import { LockOutlined, CloudOutlined, EditOutlined } from '@ant-design/icons';
import React from 'react';

export type OwnershipType = 'hr' | 'connector' | 'manual';

export interface FieldOwnershipProps {
  owner: OwnershipType;
  source?: string; // e.g., "Workday", "Entra ID"
}

const OWNERSHIP_CONFIG: Record<
  OwnershipType,
  { color: string; icon: React.ReactNode; label: string; tooltip: string }
> = {
  hr: {
    color: 'processing',
    icon: <LockOutlined />,
    label: 'HR Managed',
    tooltip: 'This field is managed by the HR system and cannot be edited here.',
  },
  connector: {
    color: 'success',
    icon: <CloudOutlined />,
    label: 'Synced',
    tooltip: 'This field is synced from a connected system.',
  },
  manual: {
    color: 'default',
    icon: <EditOutlined />,
    label: 'Manual',
    tooltip: 'This field can be edited manually.',
  },
};

export function FieldOwnership({ owner, source }: FieldOwnershipProps) {
  const config = OWNERSHIP_CONFIG[owner];
  const display = source || config.label;
  const ariaLabel = source
    ? `${display}: Field managed by ${source}`
    : `${display}: ${config.tooltip}`;
  return (
    <Tooltip
      trigger={['hover', 'focus']}
      title={`${config.tooltip}${source ? ` Source: ${source}` : ''}`}
    >
      <button
        type="button"
        aria-label={ariaLabel}
        style={{
          background: 'none',
          border: 'none',
          padding: 0,
          marginLeft: 8,
          cursor: 'help',
          display: 'inline-flex',
          alignItems: 'center',
        }}
      >
        <Tag color={config.color} icon={config.icon} style={{ margin: 0 }}>
          {display}
        </Tag>
      </button>
    </Tooltip>
  );
}
