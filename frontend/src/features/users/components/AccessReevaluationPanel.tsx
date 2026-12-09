/**
 * AccessReevaluationPanel — "Re-evaluate access" on the Access tab.
 *
 * Opens a preview first (simulate before commit): what changed in the profile since the
 * identity's access was last applied, and the entitlements a re-evaluation would add and remove
 * (GET /identity/:id/access/preview, read-only), including what the person's linked admin accounts
 * would lose through a connector and what the run would leave with its reason (a re-evaluation
 * grants them nothing). Confirming starts the mover workflow
 * (POST /identity/:id/access/re-evaluate, operator role); its progress and result appear on the
 * Timeline tab.
 */
import React, { useState } from 'react';
import { Alert, Button, Modal, Skeleton, Space, Tag, Typography, message } from 'antd';
import { SyncOutlined } from '@ant-design/icons';
import { ErrorState } from '@shared/ErrorState';
import { useAccessPreview, useReevaluateAccess } from '@api/access-change-api';
import { usePermission } from '../../../auth/usePermission';
import type {
  IAccessPreview,
  IAccessPreviewEntitlement,
  IAccessPreviewPrivileged,
} from '../../../interfaces';

const { Text, Paragraph } = Typography;

function displayValue(value: unknown): string {
  if (value === null || value === undefined || value === '') return '—';
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return String(value);
  }
  return JSON.stringify(value);
}

function apiMessage(error: unknown): string {
  const data = (error as { response?: { data?: { message?: unknown } } })?.response?.data;
  if (typeof data?.message === 'string' && data.message) return data.message;
  return error instanceof Error ? error.message : 'Unknown error';
}

const EntitlementList: React.FC<{
  label: string;
  /** Tag colour of a change the mover applies; none: uncoloured. */
  color?: string;
  items: IAccessPreviewEntitlement[];
}> = ({ label, color, items }) =>
  items.length === 0 ? null : (
    <div>
      <Text strong>{label}</Text>
      <div style={{ marginTop: 4 }}>
        {items.map((e) => (
          <Tag
            key={`${e.type}|${e.target}|${e.targetId}`}
            color={e.appliedByMover ? color : undefined}
          >
            {e.targetId} <Text type="secondary">({e.target})</Text>
          </Tag>
        ))}
      </div>
    </div>
  );

/** Whether the preview removes privileged access from an existing admin account (a connector call). */
const removesPrivileged = (preview?: IAccessPreview) =>
  (preview?.privileged ?? []).some((p) => !!p.adminIdentityId && p.toRemove.length > 0);

/**
 * The linked admin accounts' side, as the run would apply it: what a connector would remove, what
 * the run would not remove and why, and what is justified but not granted.
 */
const PrivilegedPart: React.FC<{ privileged: IAccessPreviewPrivileged[] }> = ({ privileged }) => (
  <Space direction="vertical" size="small" style={{ width: '100%' }}>
    <Text strong>Linked admin accounts</Text>
    {privileged.map((p) => (
      <Space
        key={`${p.adminTier}|${p.adminIdentityId ?? ''}`}
        direction="vertical"
        size={4}
        style={{ width: '100%' }}
      >
        {p.adminIdentityId && (
          <EntitlementList
            label={`Would remove from the ${p.adminTier} admin account`}
            color="red"
            items={p.toRemove}
          />
        )}
        {(p.notRemoved ?? []).map((n) => (
          <EntitlementList
            key={`${n.system}|${n.outcome}`}
            label={`Not removed in ${n.system}: ${n.reason}`}
            items={n.entitlements.map((e) => ({ ...e, appliedByMover: false }))}
          />
        ))}
        <EntitlementList
          label={`Justified now, not granted (${p.adminTier})`}
          items={p.notGranted}
        />
        {p.unjustified && p.adminIdentityId && (
          <Text type="secondary">
            After this the policies grant the {p.adminTier} admin account nothing. It is left in
            place.
          </Text>
        )}
      </Space>
    ))}
    <Alert
      type="warning"
      showIcon
      message="Privileged access"
      description="A re-evaluation removes from a linked admin account what the profile no longer justifies. It grants no privileged access and creates no admin account: [Provision] on the Users page provisions what the profile newly justifies."
    />
  </Space>
);

const WHERE = 'Joiners, movers and leavers, HR movers';

/** What the check of a backfilled baseline has done so far, as its record's status says. */
function checkState(check: IAccessPreview['baselineVerification']): string {
  const at = check?.checkedAt ? new Date(check.checkedAt).toLocaleString() : '';
  switch (check?.status) {
    case 'pending-review': {
      const n = check.findings;
      return `The check of ${at} found access beyond the profile: ${n} ${n === 1 ? 'entitlement awaits' : 'entitlements await'} a decision of a policy-admin under ${WHERE}.`;
    }
    case 'incomplete':
      return `The check of ${at} could not read every system or entitlement, so access from before that day may remain there. A policy-admin sees why under ${WHERE}.`;
    case 'skipped':
      return 'The check leaves this identity out: it does not check service and admin accounts, identities whose status takes their access away, or anyone while the tenant has no active policy.';
    case 'removing':
      return `After the check of ${at} a policy-admin decided what to remove from the account; the removal is running.`;
    case 'verified':
      return `The check of ${at} verified it.`;
    default:
      return `Its account has not been checked against it yet, so access from before that day may remain. A policy-admin checks it under ${WHERE}.`;
  }
}

const PreviewBody: React.FC<{ preview: IAccessPreview }> = ({ preview }) => {
  const since = preview.baselineRecordedAt
    ? new Date(preview.baselineRecordedAt).toLocaleString()
    : null;
  // A baseline a migration recorded: no access was applied on that date
  const backfilled = preview.baselineBackfilledAt
    ? new Date(preview.baselineBackfilledAt).toLocaleString()
    : null;
  const notByMover = [...preview.toAdd, ...preview.toRemove].filter((e) => !e.appliedByMover);
  const nothing = preview.changes.length === 0;
  const privileged = preview.privileged ?? [];
  return (
    <Space direction="vertical" size="middle" style={{ width: '100%' }}>
      {preview.blockedReason && <Alert type="info" showIcon message={preview.blockedReason} />}
      {backfilled && (
        <Alert
          type="info"
          showIcon
          message={`This identity's access baseline was recorded by a migration on ${backfilled}, from the profile of that day. ${checkState(preview.baselineVerification)}`}
        />
      )}
      {since && nothing && (
        <Paragraph>
          {backfilled
            ? `The profile equals the baseline recorded on ${since}.`
            : `Nothing changed since access was last applied (${since}).`}{' '}
          A re-evaluation would change nothing.
        </Paragraph>
      )}
      {since && !nothing && (
        <div>
          <Text strong>
            {backfilled
              ? `Changed since the baseline recorded on ${since}`
              : `Changed since access was last applied (${since})`}
          </Text>
          <ul style={{ margin: '4px 0 0', paddingLeft: 20 }}>
            {preview.changes.map((c) => (
              <li key={c.field}>
                <Text code>{c.field}</Text> {displayValue(c.before)} → {displayValue(c.after)}
              </li>
            ))}
          </ul>
        </div>
      )}
      {since &&
        !nothing &&
        preview.toAdd.length === 0 &&
        preview.toRemove.length === 0 &&
        privileged.length === 0 && (
          <Paragraph>The policies give the same entitlements: no access would change.</Paragraph>
        )}
      <EntitlementList label="Would add" color="green" items={preview.toAdd} />
      <EntitlementList label="Would remove" color="red" items={preview.toRemove} />
      {notByMover.length > 0 && (
        <Alert
          type="warning"
          showIcon
          message="Not applied by the re-evaluation"
          description={`The mover changes groups in Entra ID, Active Directory, Okta and SCIM, and directory roles and licenses in Entra ID, nothing else. Not applied: ${notByMover
            .map((e) => `${e.targetId} (${e.target})`)
            .join(', ')}.`}
        />
      )}
      {privileged.length > 0 && <PrivilegedPart privileged={privileged} />}
    </Space>
  );
};

export const AccessReevaluationPanel: React.FC<{ identityId: string }> = ({ identityId }) => {
  const [open, setOpen] = useState(false);
  const canOperate = usePermission('operator');
  const preview = useAccessPreview(identityId, open);
  const reevaluate = useReevaluateAccess(identityId);

  const confirm = () =>
    reevaluate.mutate(undefined, {
      onSuccess: () => {
        message.success(
          'Re-evaluation started. Its progress and result appear on the Timeline tab.',
        );
        setOpen(false);
      },
      onError: (error) => {
        message.error(`Re-evaluation not started: ${apiMessage(error)}`);
      },
    });

  return (
    <>
      <Space style={{ width: '100%', justifyContent: 'space-between' }} wrap>
        <Text type="secondary">
          Compare the profile with the one this identity&apos;s access was last applied with.
        </Text>
        <Button icon={<SyncOutlined />} onClick={() => setOpen(true)}>
          Re-evaluate access
        </Button>
      </Space>
      <Modal
        title="Re-evaluate access"
        open={open}
        onCancel={() => setOpen(false)}
        okText="Re-evaluate access"
        onOk={confirm}
        okButtonProps={{
          disabled: !canOperate || !preview.data?.canReevaluate,
          loading: reevaluate.isPending,
          danger: (preview.data?.toRemove.length ?? 0) > 0 || removesPrivileged(preview.data),
        }}
        destroyOnHidden
      >
        {preview.isLoading ? (
          <Skeleton active paragraph={{ rows: 4 }} />
        ) : preview.isError ? (
          <ErrorState
            compact
            title="Could not load the access preview"
            error={preview.error}
            onRetry={() => preview.refetch()}
          />
        ) : preview.data ? (
          <Space direction="vertical" size="middle" style={{ width: '100%' }}>
            <PreviewBody preview={preview.data} />
            {!canOperate && (
              <Text type="secondary">Re-evaluating access requires the operator role.</Text>
            )}
          </Space>
        ) : null}
      </Modal>
    </>
  );
};
