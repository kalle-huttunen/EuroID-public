import { Tag, theme } from 'antd';
import { useSocket } from '@api/realtime';

/** Compact "Live" tag — renders only when WebSocket is connected */
export function LiveBadge() {
  const { status } = useSocket();
  const { token } = theme.useToken();
  if (status !== 'connected') return null;
  return (
    <span role="status" aria-live="polite" aria-label="Real-time connection active">
      <Tag color="success" style={{ color: token.colorSuccessText }}>
        Live
      </Tag>
    </span>
  );
}
