/**
 * Leaver batches waiting for approval. A batch holds every leaver of one HR sync that exceeded
 * the mass-leaver limit, or the one person an identity provider deactivated through SCIM (an IdP
 * batch, which never starts on its own); none of them is offboarded until an admin approves. The
 * identity list is the impact preview, and the approval dialog of an IdP batch also lists what
 * the offboarding removes, read afresh for each opening and confirmable only once that read has
 * answered; approve and reject each ask for confirmation.
 */
import React, { useState } from 'react';
import {
  App,
  Button,
  Card,
  Flex,
  Input,
  Modal,
  Skeleton,
  Space,
  Tag,
  Typography,
  theme,
} from 'antd';
import { CheckOutlined, CloseOutlined, PauseCircleOutlined } from '@ant-design/icons';
import {
  useDecideLeaverBatch,
  useForgetOffboardImpact,
  useLeaverBatches,
  useOffboardImpact,
} from '@api/leavers-api';
import { usePermission } from '../../auth/usePermission';
import { EmptyState } from '../../components/common/EmptyState';
import { ErrorState } from '@shared/ErrorState';
import dayjs from 'dayjs';
import relativeTime from 'dayjs/plugin/relativeTime';
import type { ILeaverBatch, LeaverReason } from '../../interfaces';
import { LeaverItemsTable } from './LeaverItemsTable';
import { APPROVAL_WARNING_SECONDS, approvalOutcome } from './batch-approval-outcome';
import {
  BATCH_STATUS_LABEL,
  BATCH_STATUS_TAG,
  REASON_LABEL,
  REASON_TAG,
  isIdpBatch,
} from './leaver-labels';
import { OffboardImpactList } from './OffboardImpactList';
import { apiErrorMessage } from '../dead-letter/dead-letter-labels';

const { Text, Paragraph } = Typography;
dayjs.extend(relativeTime);

function plural(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

type Decision = { batch: ILeaverBatch; decision: 'approve' | 'reject' };

/** What the confirmation dialog says the decision does. */
function decisionText({ batch, decision }: Decision): string {
  if (isIdpBatch(batch)) {
    const who = batch.items[0]?.displayName ?? 'this person';
    return decision === 'approve'
      ? `This starts the offboarding workflow for ${who}, whom the identity provider deactivated: their accounts in connected systems are disabled or deleted. If the identity provider has reactivated them since, they are skipped.`
      : `${who} is not offboarded. The same deactivation is not raised again; a new deactivation after the identity provider reactivates them is.`;
  }
  return decision === 'approve'
    ? `This starts the offboarding workflow for ${plural(batch.identityCount, 'identity', 'identities')} from ${batch.sourceName}: their accounts in connected systems are disabled or deleted. Anyone back in the feed since is skipped.`
    : `No identity in this batch is offboarded. The same HR data will not raise them again; a change in the feed will.`;
}

function ReasonSummary({ counts }: { counts: ILeaverBatch['reasonCounts'] }) {
  const entries = Object.entries(counts).filter(([, n]) => (n ?? 0) > 0) as Array<
    [LeaverReason, number]
  >;
  return (
    <Space size={4} wrap>
      {entries.map(([reason, n]) => (
        <Tag key={reason} color={REASON_TAG[reason]}>
          {REASON_LABEL[reason]}: {n}
        </Tag>
      ))}
    </Space>
  );
}

function BatchCard({
  batch,
  canDecide,
  onDecide,
}: {
  batch: ILeaverBatch;
  canDecide: boolean;
  onDecide: (d: Decision) => void;
}) {
  const { token } = theme.useToken();
  const idp = isIdpBatch(batch);
  const found = batch.createdAt ? dayjs(batch.createdAt).fromNow() : 'recently';
  return (
    <Card
      style={{ borderLeft: `3px solid ${token.colorWarning}` }}
      // The decision buttons share the title row and wrap below the title on a narrow screen:
      // as the card's `extra` they squeezed the title to a few letters at 400 px.
      styles={{ title: { whiteSpace: 'normal', paddingBlock: token.paddingSM } }}
      title={
        <Flex wrap gap={8} align="center" justify="space-between">
          <Space wrap size={8}>
            <PauseCircleOutlined style={{ color: token.colorWarning }} aria-hidden />
            {idp ? (
              <span>
                Deactivated by the identity provider through <Text code>{batch.sourceName}</Text>
              </span>
            ) : (
              <span>
                {plural(batch.identityCount, 'leaver')} from <Text code>{batch.sourceName}</Text>
              </span>
            )}
            <Tag color={BATCH_STATUS_TAG[batch.status]}>{BATCH_STATUS_LABEL[batch.status]}</Tag>
          </Space>
          {canDecide && (
            <Space wrap>
              <Button
                icon={<CloseOutlined />}
                onClick={() => onDecide({ batch, decision: 'reject' })}
              >
                Reject
              </Button>
              <Button
                type="primary"
                danger
                icon={<CheckOutlined />}
                onClick={() => onDecide({ batch, decision: 'approve' })}
              >
                Approve and offboard
              </Button>
            </Space>
          )}
        </Flex>
      }
    >
      <Space direction="vertical" size={12} style={{ width: '100%' }}>
        {idp ? (
          <Text type="secondary">
            Reported {found} by the identity provider through SCIM. A deactivation by the identity
            provider never starts offboarding on its own: approve to offboard the person, or reject.
          </Text>
        ) : (
          <Text type="secondary">
            Found {found}. On its own this sync could start at most{' '}
            {plural(batch.allowance, 'offboarding')} (
            {plural(batch.activeIdentityCount, 'active identity', 'active identities')}), so it
            started none.
          </Text>
        )}
        <ReasonSummary counts={batch.reasonCounts} />
        <LeaverItemsTable items={batch.items} />
      </Space>
    </Card>
  );
}

export const PendingLeaverBatches: React.FC = () => {
  const { message } = App.useApp();
  const { data: batches, isLoading, isError, error, refetch } = useLeaverBatches('pending');
  const decide = useDecideLeaverBatch();
  const canDecide = usePermission('policy-admin');
  const [pending, setPending] = useState<Decision | null>(null);
  const [comment, setComment] = useState('');
  // What offboarding the one member of an IdP batch removes, read when its approval opens
  const impactOf = (d: Decision | null) =>
    d?.decision === 'approve' && isIdpBatch(d.batch) ? d.batch.items[0]?.identityId : undefined;
  const impactFor = impactOf(pending);
  const impact = useOffboardImpact(impactFor);
  const forgetImpact = useForgetOffboardImpact();

  const open = (d: Decision) => {
    // Every opening reads the impact afresh: the dialog is never confirmed on an answer cached
    // from an earlier opening, which may no longer be what the offboarding removes
    const identityId = impactOf(d);
    if (identityId) forgetImpact(identityId);
    setPending(d);
  };

  const close = () => {
    setPending(null);
    setComment('');
  };

  const confirm = async () => {
    if (!pending) return;
    try {
      const result = await decide.mutateAsync({
        batchId: pending.batch.id,
        decision: pending.decision,
        comment: comment.trim() || undefined,
      });
      if (pending.decision === 'approve') {
        const outcome = approvalOutcome(result, 'offboarding');
        if (outcome.level === 'warning') {
          message.warning(outcome.text, APPROVAL_WARNING_SECONDS);
        } else {
          message.success(outcome.text);
        }
      } else {
        message.success('Batch rejected: no offboarding started');
      }
      close();
    } catch (err) {
      message.error(apiErrorMessage(err, 'Decision failed'));
    }
  };

  if (isLoading) return <Skeleton active paragraph={{ rows: 6 }} />;
  if (isError) {
    return (
      <ErrorState
        compact
        title="Pending leaver batches could not be loaded"
        error={error}
        onRetry={() => void refetch()}
      />
    );
  }
  if (!batches?.length) {
    return (
      <EmptyState
        title="No leaver batches waiting"
        description="HR syncs offboard their leavers on their own while they stay within the mass-leaver limit. A sync above it pauses here, as does every deactivation by an identity provider through SCIM."
      />
    );
  }

  const approving = pending?.decision === 'approve';
  const idpPending = pending ? isIdpBatch(pending.batch) : false;
  // Confirmable only on an answer this opening fetched (a 404 answers null: nothing to remove)
  const impactBlocks = approving && idpPending && !impact.isSuccess;
  return (
    <>
      <Space direction="vertical" size={16} style={{ width: '100%' }}>
        {batches.map((batch) => (
          <BatchCard key={batch.id} batch={batch} canDecide={canDecide} onDecide={open} />
        ))}
      </Space>
      <Modal
        open={!!pending}
        title={approving ? 'Approve leaver batch' : 'Reject leaver batch'}
        okText={
          approving
            ? `Offboard ${plural(pending?.batch.identityCount ?? 0, 'identity', 'identities')}`
            : 'Reject batch'
        }
        okButtonProps={{ danger: approving, disabled: impactBlocks }}
        confirmLoading={decide.isPending}
        onOk={confirm}
        onCancel={close}
        destroyOnHidden
      >
        {pending && (
          <Space direction="vertical" style={{ width: '100%' }}>
            <Paragraph style={{ margin: 0 }}>{decisionText(pending)}</Paragraph>
            {approving && idpPending && <OffboardImpactList impact={impact} />}
            <Input.TextArea
              rows={3}
              maxLength={500}
              value={comment}
              onChange={(e) => setComment(e.target.value)}
              placeholder={approving ? 'Comment (optional)' : 'Reason (recommended)'}
              aria-label="Decision comment"
            />
          </Space>
        )}
      </Modal>
    </>
  );
};
