/**
 * Live progress view for bulk provisioning. Polls status and partial results; shows approval gate for deletes.
 */
import React, { useEffect, useState } from 'react';
import { Progress, Alert, Button, Input, Modal, Table, Space, Typography, Spin, theme } from 'antd';
import {
  CheckCircleOutlined,
  CloseCircleOutlined,
  ExclamationCircleOutlined,
} from '@ant-design/icons';
import { axiosInstance } from '@api/data';
import { BULK_PROVISIONING_API } from '@config/api-routes';
import { POLL_INTERVALS } from '@config/polling';
import { PAGE_SIZES } from '@config/pagination';
import { apiErrorMessage } from '../dead-letter/dead-letter-labels';
import { useAuthContext } from '../../auth/auth-context';

const { Text } = Typography;

const LEGACY_INITIATORS = new Set(['admin', 'bulkprovisioningservice']);

export interface ProgressState {
  workflowId: string;
  status: string;
  currentPhase: string;
  triggeredBy?: string;
  progress?: {
    phase: string;
    currentOperation: number;
    totalOperations: number;
    percentComplete: number;
    operationsSuccessful: number;
    operationsFailed: number;
    estimatedTimeRemainingMs: number;
  };
}

interface BulkProgressProps {
  workflowId: string | null;
  onComplete: () => void;
  onStatusChange?: (status: string) => void;
}

export const BulkProgress: React.FC<BulkProgressProps> = ({
  workflowId,
  onComplete,
  onStatusChange,
}) => {
  const { token } = theme.useToken();
  const auth = useAuthContext();
  const [state, setState] = useState<ProgressState | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [approving, setApproving] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [approveModalOpen, setApproveModalOpen] = useState(false);
  const [cancelModalOpen, setCancelModalOpen] = useState(false);
  const [partialResults, setPartialResults] = useState<
    Array<{ operationId: string; success?: boolean; email?: string; error?: string }>
  >([]);

  const poll = React.useCallback(async () => {
    if (!workflowId) return;
    try {
      const [statusRes, partialRes] = await Promise.all([
        axiosInstance.get(`${BULK_PROVISIONING_API}/status/${encodeURIComponent(workflowId)}`),
        axiosInstance.get(
          `${BULK_PROVISIONING_API}/partial-results/${encodeURIComponent(workflowId)}`,
        ),
      ]);
      const statusJson = statusRes.data;
      const nextStatus = statusJson.status ?? 'UNKNOWN';
      setState({
        workflowId,
        status: nextStatus,
        currentPhase: statusJson.currentPhase ?? statusJson.progress?.phase ?? '—',
        triggeredBy: statusJson.triggeredBy,
        progress: statusJson.progress ?? undefined,
      });
      onStatusChange?.(nextStatus);
      const partialJson = partialRes.data;
      const results = partialJson?.results ?? partialJson ?? [];
      setPartialResults(Array.isArray(results) ? results : []);
      setError(null);
    } catch (e) {
      setError(apiErrorMessage(e, 'Poll failed'));
    } finally {
      setLoading(false);
    }
  }, [workflowId, onStatusChange]);

  useEffect(() => {
    setState(null);
    setPartialResults([]);
    setError(null);
    if (!workflowId) return;
    setLoading(true);
    poll();
    const interval = setInterval(poll, POLL_INTERVALS.PROVISIONING_MS);
    return () => clearInterval(interval);
  }, [workflowId, poll]);

  useEffect(() => {
    if (!state?.status) return;
    const done = ['COMPLETED', 'FAILED', 'CANCELLED', 'TERMINATED', 'TIMED_OUT'].includes(
      state.status,
    );
    if (done) onComplete();
  }, [state?.status, onComplete]);

  const approveDeletes = async () => {
    if (!workflowId) return;
    setApproving(true);
    try {
      await axiosInstance.post(
        `${BULK_PROVISIONING_API}/approve-deletes/${encodeURIComponent(workflowId)}`,
      );
      setApproveModalOpen(false);
      await poll();
    } catch (e) {
      setError(apiErrorMessage(e, 'Approve failed'));
      setApproveModalOpen(false);
    } finally {
      setApproving(false);
    }
  };

  const cancelWorkflow = async () => {
    if (!workflowId) return;
    setCancelling(true);
    try {
      await axiosInstance.post(`${BULK_PROVISIONING_API}/cancel/${encodeURIComponent(workflowId)}`);
      setCancelModalOpen(false);
      await poll();
    } catch (e) {
      setError(apiErrorMessage(e, 'Cancel failed'));
      setCancelModalOpen(false);
    } finally {
      setCancelling(false);
    }
  };

  const viewerPrincipal = (auth.user?.profile?.email ?? auth.user?.profile?.sub ?? '')
    .trim()
    .toLowerCase();
  const initiatorPrincipal = (state?.triggeredBy ?? '').trim().toLowerCase();
  const isInitiator =
    !!viewerPrincipal &&
    !!initiatorPrincipal &&
    !LEGACY_INITIATORS.has(initiatorPrincipal) &&
    viewerPrincipal === initiatorPrincipal;
  const handoffUrl = workflowId
    ? `${typeof window !== 'undefined' ? window.location.origin : ''}/bulk-operations?workflowId=${encodeURIComponent(workflowId)}`
    : '';

  const phase = state?.currentPhase ?? state?.progress?.phase ?? '—';
  const progressPercent = state?.progress?.percentComplete ?? 0;
  const totalOps = state?.progress?.totalOperations ?? 0;
  // The workflow counts every processed operation in currentOperation (successes included)
  const completedOps = state?.progress?.currentOperation ?? 0;
  const failedOps = state?.progress?.operationsFailed ?? 0;
  const awaitingApproval = phase === 'AWAITING_DELETE_APPROVAL';
  const estimatedSec = state?.progress?.estimatedTimeRemainingMs
    ? Math.round(state.progress.estimatedTimeRemainingMs / 1000)
    : undefined;

  if (!workflowId) {
    return (
      <Alert message="No workflow started. Go back to Preview and click Execute." type="info" />
    );
  }

  if (loading && !state) {
    return (
      <Spin size="large" tip="Loading progress…">
        <div style={{ minHeight: 200 }} />
      </Spin>
    );
  }

  // Nothing to show yet: the error alone. Otherwise the panel stays (Approve deletes, Cancel)
  // with the error above it until the next poll succeeds.
  if (error && !state) {
    return <Alert message={error} type="error" showIcon />;
  }

  const partialColumns = [
    { title: 'Operation', dataIndex: 'operationId', key: 'operationId', ellipsis: true },
    { title: 'Email', dataIndex: 'email', key: 'email', ellipsis: true },
    {
      title: 'Status',
      key: 'status',
      render: (_: unknown, r: { success?: boolean; error?: string }) =>
        r.success === true ? (
          <CheckCircleOutlined style={{ color: token.colorSuccess }} />
        ) : r.success === false ? (
          <CloseCircleOutlined style={{ color: token.colorError }} />
        ) : (
          '—'
        ),
    },
    { title: 'Error', dataIndex: 'error', key: 'error', ellipsis: true },
  ];

  return (
    <Space direction="vertical" size="middle" style={{ width: '100%' }}>
      {error && <Alert message={error} type="error" showIcon />}
      <Progress
        type="line"
        percent={progressPercent}
        status={state?.status === 'FAILED' ? 'exception' : undefined}
        format={() => `${progressPercent}%`}
      />
      <div>
        <Text strong>Phase: </Text>
        <Text>{phase}</Text>
        {estimatedSec != null && estimatedSec > 0 && (
          <Text type="secondary" style={{ marginLeft: 8 }}>
            ~{estimatedSec}s remaining
          </Text>
        )}
      </div>
      <div>
        <Text>
          Completed: {completedOps} / {totalOps}
        </Text>
        {failedOps > 0 && (
          <Text type="danger" style={{ marginLeft: 8 }}>
            Failed: {failedOps}
          </Text>
        )}
      </div>

      {awaitingApproval && isInitiator && (
        <Alert
          message="Segregation of Duties: another operator must approve these deletes"
          description={
            <Space direction="vertical" style={{ width: '100%' }}>
              <Text>
                You initiated this batch ({state?.triggeredBy}). Share this handoff link with a
                second operator so they can open and approve the deletes:
              </Text>
              <Input readOnly value={handoffUrl} aria-label="Delete approval handoff link" />
              <Button danger onClick={() => setCancelModalOpen(true)} loading={cancelling}>
                Cancel workflow
              </Button>
            </Space>
          }
          type="warning"
          showIcon
          icon={<ExclamationCircleOutlined />}
        />
      )}

      {awaitingApproval && !isInitiator && (
        <Alert
          message="Delete operations require your approval"
          description={
            <Space>
              <Button type="primary" onClick={() => setApproveModalOpen(true)} loading={approving}>
                Approve deletes
              </Button>
              <Button danger onClick={() => setCancelModalOpen(true)} loading={cancelling}>
                Cancel workflow
              </Button>
            </Space>
          }
          type="warning"
          showIcon
          icon={<ExclamationCircleOutlined />}
        />
      )}

      {!awaitingApproval && ['RUNNING', 'ACTIVE'].includes(state?.status ?? '') && (
        <Button danger onClick={() => setCancelModalOpen(true)} loading={cancelling}>
          Cancel workflow
        </Button>
      )}

      <Modal
        title="Approve delete operations?"
        open={approveModalOpen}
        onOk={approveDeletes}
        onCancel={() => !approving && setApproveModalOpen(false)}
        okText="Confirm approve"
        okButtonProps={{ danger: true }}
        confirmLoading={approving}
      >
        <p>This allows the batch to permanently delete the queued target accounts.</p>
      </Modal>

      <Modal
        title="Cancel running workflow?"
        open={cancelModalOpen}
        onOk={cancelWorkflow}
        onCancel={() => !cancelling && setCancelModalOpen(false)}
        okText="Confirm cancel"
        okButtonProps={{ danger: true }}
        confirmLoading={cancelling}
      >
        <p>The workflow will stop and roll back completed reversible operations.</p>
      </Modal>

      {partialResults.length > 0 && (
        <>
          <Text strong>Partial results</Text>
          <Table
            size="small"
            columns={partialColumns}
            dataSource={partialResults.map((r, i) => ({ ...r, key: r.operationId ?? i }))}
            pagination={{ pageSize: PAGE_SIZES.DEFAULT }}
            scroll={{ x: 'max-content' }}
          />
        </>
      )}
    </Space>
  );
};
