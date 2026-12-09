/**
 * DriftIndicator – shows sync status for a profile field.
 * Green checkmark when in sync, yellow warning when drifted (with tooltip).
 */

import { Tooltip, theme } from 'antd';
import { CheckCircleOutlined, WarningOutlined } from '@ant-design/icons';

export interface DriftIndicatorProps {
  field: string;
  isSynced: boolean;
  expectedValue?: string;
  actualValue?: string;
  connector?: string;
  onFix?: () => void;
}

export function DriftIndicator({
  field: _field,
  isSynced,
  expectedValue,
  actualValue,
  connector,
  onFix,
}: DriftIndicatorProps) {
  const { token } = theme.useToken();

  if (isSynced) {
    return (
      <span role="status" aria-label="In sync">
        <Tooltip title="In sync across all systems" trigger={['hover', 'focus']}>
          <button
            type="button"
            aria-label="In sync across all systems"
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
            <CheckCircleOutlined style={{ color: token.colorSuccessText }} aria-hidden />
          </button>
        </Tooltip>
      </span>
    );
  }

  return (
    <span role="status" aria-label="Drift detected">
      <Tooltip
        trigger={['hover', 'focus']}
        title={
          <div>
            <p>
              Hub says: <strong>{expectedValue ?? '—'}</strong>
            </p>
            <p>
              {connector ?? 'Target'} says: <strong>{actualValue ?? '—'}</strong>
            </p>
            {onFix && (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  onFix();
                }}
                style={{
                  background: 'none',
                  border: 'none',
                  padding: 0,
                  color: token.colorLink,
                  cursor: 'pointer',
                  textDecoration: 'underline',
                }}
              >
                Click to Fix
              </button>
            )}
          </div>
        }
      >
        <button
          type="button"
          aria-label="Drift detected details"
          onClick={
            onFix
              ? (e) => {
                  e.stopPropagation();
                  onFix();
                }
              : undefined
          }
          style={{
            background: 'none',
            border: 'none',
            padding: 0,
            marginLeft: 8,
            cursor: onFix ? 'pointer' : 'help',
            display: 'inline-flex',
            alignItems: 'center',
          }}
        >
          <WarningOutlined style={{ color: token.colorWarningText }} aria-hidden />
        </button>
      </Tooltip>
    </span>
  );
}
