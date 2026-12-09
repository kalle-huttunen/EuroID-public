/**
 * The decision for one identity after the check of its backfilled access baseline: one checkbox
 * per finding still open (what the account holds that an active policy grants to somebody and
 * this profile does not), selected unless the finding carries a note (EuroID may be unable to
 * remove it). The selected findings are removed, the rest kept; the removal checks the account
 * again first and removes only what is still there. The decision names the check its list came
 * from: when a later check replaced the findings, the API refuses it (409), the modal closes and
 * the list reloads for a new review.
 */
import React, { useState } from 'react';
import { Alert, App, Checkbox, Input, Modal, Space, Typography } from 'antd';
import { isConflict, useDecideBaselineVerification } from '@api/baseline-verification-api';
import type { IBaselineFinding, IBaselineVerificationItem } from '../../interfaces';
import { apiErrorMessage } from '../dead-letter/dead-letter-labels';
import { findingKey, findingLabel, openFindings } from './baseline-labels';

const { Text, Paragraph } = Typography;

const Body: React.FC<{
  item: IBaselineVerificationItem;
  findings: IBaselineFinding[];
  selected: Set<string>;
  toggle: (key: string) => void;
  comment: string;
  setComment: (c: string) => void;
}> = ({ item, findings, selected, toggle, comment, setComment }) => {
  const failures = item.lastRemoval?.failures ?? [];
  return (
    <Space direction="vertical" style={{ width: '100%' }}>
      <Paragraph style={{ margin: 0 }}>
        What {item.displayName}&apos;s account holds that an active policy grants to somebody and
        this person&apos;s profile does not. Selected entitlements are removed; the others are kept.
        The account is read again first, and only what it still holds is removed.
      </Paragraph>
      {failures.length > 0 && (
        <Alert
          type="warning"
          showIcon
          message="The last removal did not finish"
          description={failures.map((f) => `${f.system}: ${f.reason}`).join('; ')}
        />
      )}
      {findings.map((f) => {
        const key = findingKey(f);
        return (
          <div key={key}>
            <Checkbox checked={selected.has(key)} onChange={() => toggle(key)}>
              {findingLabel(f)}
              {f.sourcePolicy && <Text type="secondary"> from {f.sourcePolicy}</Text>}
            </Checkbox>
            {f.note && (
              <div style={{ marginLeft: 24 }}>
                <Text type="warning">{f.note}</Text>
              </div>
            )}
          </div>
        );
      })}
      <Input.TextArea
        rows={2}
        maxLength={500}
        value={comment}
        onChange={(e) => setComment(e.target.value)}
        placeholder="Comment (optional)"
        aria-label="Decision comment"
      />
    </Space>
  );
};

export const BaselineReviewModal: React.FC<{
  item: IBaselineVerificationItem | null;
  onClose: () => void;
}> = ({ item, onClose }) => {
  const { message } = App.useApp();
  const decide = useDecideBaselineVerification();
  const findings = item ? openFindings(item) : [];
  const [selected, setSelected] = useState<Set<string> | null>(null);
  const [comment, setComment] = useState('');
  // Until the person changes it: every finding without a note
  const chosen = selected ?? new Set(findings.filter((f) => !f.note).map(findingKey));
  const toggle = (key: string) => {
    const next = new Set(chosen);
    if (next.has(key)) next.delete(key);
    else next.add(key);
    setSelected(next);
  };
  const close = () => {
    setSelected(null);
    setComment('');
    onClose();
  };
  const remove = findings.filter((f) => chosen.has(findingKey(f)));
  const keep = findings.length - remove.length;

  const confirm = async () => {
    if (!item) return;
    try {
      await decide.mutateAsync({
        identityId: item.identityId,
        remove: remove.map((f) => ({ system: f.system, type: f.type, nativeId: f.nativeId })),
        checkedAt: item.checkedAt,
        comment: comment.trim() || undefined,
      });
      message.success(
        remove.length > 0
          ? 'Removal started. The identity timeline shows what was removed.'
          : 'Decision saved: everything is kept.',
      );
      close();
    } catch (err) {
      if (isConflict(err)) {
        // The list reloads (useDecideBaselineVerification): the person decides on what it shows now
        message.warning(apiErrorMessage(err, 'The findings changed. Review them again.'));
        close();
        return;
      }
      message.error(apiErrorMessage(err, 'Decision failed'));
    }
  };

  return (
    <Modal
      open={!!item}
      title={item ? `Review ${item.displayName}` : 'Review'}
      okText={`Remove ${remove.length}, keep ${keep}`}
      okButtonProps={{ danger: remove.length > 0 }}
      confirmLoading={decide.isPending}
      onOk={confirm}
      onCancel={close}
      destroyOnHidden
    >
      {item && (
        <Body
          item={item}
          findings={findings}
          selected={chosen}
          toggle={toggle}
          comment={comment}
          setComment={setComment}
        />
      )}
    </Modal>
  );
};
