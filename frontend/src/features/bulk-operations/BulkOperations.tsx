/**
 * Bulk operations wizard: CSV upload → field mapping → preview → execute → results.
 * Orchestrates bulk-provisioning workflow via Temporal.
 */
import React, { useState, useCallback, useEffect } from 'react';
import { Card, Steps, Button, Space, Alert, Tag, Typography, message, theme } from 'antd';
import { useSearchParams } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { CsvUploader, type ParsedCsv, MAX_BULK_ROWS } from './CsvUploader';
import { FieldMapper, type FieldMapping } from './FieldMapper';
import { BulkPreview } from './BulkPreview';
import { BulkProgress } from './BulkProgress';
import { BulkResults } from './BulkResults';
import type { IBulkOperation } from '../../interfaces/bulk-operation.interface';
import { axiosInstance } from '@api/data';
import { getTenantId } from '../../auth/token-store';
import { useAuthContext } from '../../auth/auth-context';
import { LiveBadge } from '@shared/LiveBadge';
import { BULK_PROVISIONING_API } from '@config/api-routes';
import { CONNECTOR_NAME_TO_ID } from '@config/connector-mapping';
import { PageContainer, PageHeader } from '@shared/PageHeader';
import { apiErrorMessage } from '../dead-letter/dead-letter-labels';

const STEPS = [
  { title: 'Upload CSV' },
  { title: 'Map Fields' },
  { title: 'Preview & Configure' },
  { title: 'Execute' },
  { title: 'Results' },
];

const REQUIRED_BULK_FIELDS = ['firstName', 'lastName', 'email', 'sourceSystem', 'sourceUserId'];

interface ActiveBulkWorkflow {
  workflowId: string;
  triggeredBy?: string;
  currentPhase?: string;
  awaitingApproval?: boolean;
}

export const BulkOperations: React.FC = () => {
  const { token } = theme.useToken();
  const auth = useAuthContext();
  const [searchParams, setSearchParams] = useSearchParams();
  const urlWorkflowId = searchParams.get('workflowId');
  const [currentStep, setCurrentStep] = useState(urlWorkflowId ? 3 : 0);
  const [parsedCsv, setParsedCsv] = useState<ParsedCsv | null>(null);
  const [mapping, setMapping] = useState<FieldMapping>({});
  const [operationType, setOperationType] = useState<IBulkOperation['type']>('CREATE');
  const [targetSystems, setTargetSystems] = useState<string[]>([]);
  const [dryRun, setDryRun] = useState(true);
  const [continueOnError, setContinueOnError] = useState(true);
  const [batchSize, setBatchSize] = useState(10);
  const [requireApprovalForDeletes, setRequireApprovalForDeletes] = useState(true);
  const [workflowId, setWorkflowId] = useState<string | null>(urlWorkflowId);
  const [workflowStatus, setWorkflowStatus] = useState<string | null>(
    urlWorkflowId ? 'RUNNING' : null,
  );

  useEffect(() => {
    if (urlWorkflowId && urlWorkflowId !== workflowId) {
      queueMicrotask(() => {
        setWorkflowId(urlWorkflowId);
        setWorkflowStatus('RUNNING');
        setCurrentStep(3);
      });
    }
  }, [urlWorkflowId, workflowId]);

  const { data: activeWorkflows = [] } = useQuery({
    queryKey: ['bulk-provisioning', 'active'],
    queryFn: async () => {
      try {
        const { data } = await axiosInstance.get<{ workflows?: ActiveBulkWorkflow[] }>(
          `${BULK_PROVISIONING_API}/active`,
        );
        return Array.isArray(data?.workflows) ? data.workflows : [];
      } catch {
        return [];
      }
    },
    refetchInterval: 15_000,
  });

  const openExistingWorkflow = useCallback(
    (wfId: string) => {
      setWorkflowId(wfId);
      setWorkflowStatus('RUNNING');
      setCurrentStep(3);
      setSearchParams(
        (prev) => {
          const next = new URLSearchParams(prev);
          next.set('workflowId', wfId);
          return next;
        },
        { replace: true },
      );
    },
    [setSearchParams],
  );

  const toBackendTargetSystems = useCallback((names: string[]) => {
    return names.map((n) => CONNECTOR_NAME_TO_ID[n] ?? n.toLowerCase().replace(/\s+/g, '-'));
  }, []);

  const startWorkflow = useCallback(
    async (operations: IBulkOperation[]) => {
      const batchId = `batch-${Date.now()}`;
      const tenantId = getTenantId() ?? 'dev-tenant';
      const payload = {
        batchId,
        tenantId,
        operations: operations.map((op) => ({
          ...op,
          user: {
            ...op.user,
            tenantId: op.user.tenantId ?? tenantId,
            status: op.user.status ?? 'ACTIVE',
          },
          targetSystems: toBackendTargetSystems(op.targetSystems),
          priority: 'NORMAL' as const,
        })),
        dryRun,
        continueOnError,
        batchSize,
        requireApprovalForDeletes,
        initiatedBy: auth.user?.profile?.email ?? 'unknown',
        notes: 'Bulk import from CSV',
      };
      try {
        const { data: json } = await axiosInstance.post(`${BULK_PROVISIONING_API}/start`, payload);
        const wfId = json.workflowId ?? json.workflow_id;
        if (wfId) openExistingWorkflow(wfId);
        else setCurrentStep(3);
      } catch (e) {
        console.error(e);
        message.error(apiErrorMessage(e, 'Failed to start bulk job'));
      }
    },
    [
      dryRun,
      continueOnError,
      batchSize,
      requireApprovalForDeletes,
      toBackendTargetSystems,
      openExistingWorkflow,
      auth.user?.profile?.email,
    ],
  );

  // The preview keeps Execute disabled until the start request settles
  const handleExecute = useCallback(
    (operations: IBulkOperation[]) => startWorkflow(operations),
    [startWorkflow],
  );

  const handleProgressComplete = useCallback(() => {
    setCurrentStep(4);
  }, []);

  const handleStartNew = useCallback(() => {
    setCurrentStep(0);
    setParsedCsv(null);
    setMapping({});
    setTargetSystems([]);
    setWorkflowId(null);
    setWorkflowStatus(null);
    setSearchParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        next.delete('workflowId');
        return next;
      },
      { replace: true },
    );
  }, [setSearchParams]);

  const handleCsvChange = useCallback((nextCsv: ParsedCsv | null) => {
    setParsedCsv(nextCsv);
    setMapping({});
  }, []);

  const canNext = () => {
    if (currentStep === 0)
      return !!parsedCsv?.rows?.length && parsedCsv.rows.length <= MAX_BULK_ROWS;
    if (currentStep === 1) {
      const mappedValues = new Set(Object.values(mapping));
      return targetSystems.length >= 1 && REQUIRED_BULK_FIELDS.every((f) => mappedValues.has(f));
    }
    return false;
  };

  const renderStepContent = () => {
    switch (currentStep) {
      case 0:
        return <CsvUploader value={parsedCsv} onChange={handleCsvChange} />;
      case 1:
        return (
          <FieldMapper
            parsedCsv={parsedCsv}
            mapping={mapping}
            onMappingChange={setMapping}
            operationType={operationType}
            onOperationTypeChange={setOperationType}
            targetSystems={targetSystems}
            onTargetSystemsChange={setTargetSystems}
          />
        );
      case 2:
        return (
          <BulkPreview
            parsedCsv={parsedCsv}
            mapping={mapping}
            operationType={operationType}
            targetSystems={targetSystems}
            dryRun={dryRun}
            continueOnError={continueOnError}
            batchSize={batchSize}
            requireApprovalForDeletes={requireApprovalForDeletes}
            onDryRunChange={setDryRun}
            onContinueOnErrorChange={setContinueOnError}
            onBatchSizeChange={setBatchSize}
            onRequireApprovalChange={setRequireApprovalForDeletes}
            onExecute={handleExecute}
          />
        );
      case 3:
        return (
          <BulkProgress
            workflowId={workflowId}
            onComplete={handleProgressComplete}
            onStatusChange={setWorkflowStatus}
          />
        );
      case 4:
        return <BulkResults workflowId={workflowId} onStartNew={handleStartNew} />;
      default:
        return null;
    }
  };

  const isWorkflowRunning =
    currentStep === 3 &&
    (!workflowStatus || ['RUNNING', 'ACTIVE', 'UNKNOWN'].includes(workflowStatus));
  const otherActiveBatches = activeWorkflows.filter((w) => w.workflowId !== workflowId);

  return (
    <PageContainer>
      <PageHeader
        title="Bulk operations"
        titleExtra={<LiveBadge />}
        subtitle="Import a CSV, preview the impact, then provision in one batch"
      />
      {otherActiveBatches.length > 0 && (
        <Alert
          type={otherActiveBatches.some((w) => w.awaitingApproval) ? 'warning' : 'info'}
          showIcon
          style={{ marginBottom: 16 }}
          message={`${otherActiveBatches.length} active bulk ${otherActiveBatches.length === 1 ? 'batch' : 'batches'} running`}
          description={
            <Space direction="vertical" style={{ width: '100%' }}>
              {otherActiveBatches.map((w) => (
                <Space key={w.workflowId} wrap>
                  <Typography.Text code>{w.workflowId}</Typography.Text>
                  {w.triggeredBy && (
                    <Typography.Text type="secondary">by {w.triggeredBy}</Typography.Text>
                  )}
                  {w.awaitingApproval && <Tag color="orange">Awaiting delete approval</Tag>}
                  <Button
                    size="small"
                    type="primary"
                    onClick={() => openExistingWorkflow(w.workflowId)}
                  >
                    Open batch
                  </Button>
                </Space>
              ))}
            </Space>
          }
        />
      )}
      <Card>
        <Steps current={currentStep} items={STEPS} style={{ marginBottom: 24 }} />
        <div style={{ minHeight: 280 }}>{renderStepContent()}</div>
        <div style={{ marginTop: 24, display: 'flex', justifyContent: 'space-between' }}>
          {currentStep < 4 ? (
            <Button
              disabled={currentStep === 0 || isWorkflowRunning}
              onClick={() => setCurrentStep((s) => Math.max(0, s - 1))}
            >
              Back
            </Button>
          ) : (
            <span />
          )}
          {currentStep < 2 && (
            <Button
              type="primary"
              disabled={!canNext()}
              onClick={() => setCurrentStep((s) => s + 1)}
            >
              Next
            </Button>
          )}
          {currentStep === 2 && (
            <span style={{ color: token.colorTextTertiary }}>
              Use the Execute button above to run the batch.
            </span>
          )}
          {currentStep > 2 && currentStep < 4 && <span />}
          {currentStep === 4 && (
            <Button type="primary" onClick={handleStartNew}>
              Start new batch
            </Button>
          )}
        </div>
      </Card>
    </PageContainer>
  );
};
