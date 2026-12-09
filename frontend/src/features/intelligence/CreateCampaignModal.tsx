/**
 * Modal for creating an Access Review campaign. Mounted only when open so Form.useForm()
 * always attaches to a rendered Form (avoiding unconnected useForm warnings) and Form.useWatch
 * tracks conditional toggles reactively.
 */
import React from 'react';
import { DatePicker, Form, Input, InputNumber, Modal, Select, Switch } from 'antd';
import dayjs from 'dayjs';
import type { createCampaign } from '@api/intelligence-api';

const SCOPE_OPTIONS = [
  { value: 'all', label: 'All identities' },
  { value: 'department', label: 'Department' },
  { value: 'role', label: 'Role' },
  { value: 'system', label: 'System' },
];

const FREQUENCY_OPTIONS = [
  { value: 'MONTHLY', label: 'Monthly' },
  { value: 'QUARTERLY', label: 'Quarterly' },
  { value: 'SEMI_ANNUAL', label: 'Semi-Annual' },
  { value: 'ANNUAL', label: 'Annual' },
];

const ESCALATE_TO_OPTIONS = [
  { value: 'MANAGER', label: 'Manager' },
  { value: 'ADMIN', label: 'Admin' },
];

export type CreateCampaignPayload = Parameters<typeof createCampaign>[0];

export interface CreateCampaignModalProps {
  loading: boolean;
  onCreate: (payload: CreateCampaignPayload) => void;
  onCancel: () => void;
}

export const CreateCampaignModal: React.FC<CreateCampaignModalProps> = ({
  loading,
  onCreate,
  onCancel,
}) => {
  const [form] = Form.useForm();
  const scopeType = Form.useWatch('scopeType', form) ?? 'all';
  const recurring = Form.useWatch('recurring', form) ?? false;
  const escalationEnabled = Form.useWatch('escalationEnabled', form) ?? false;

  const handleOk = () => {
    form
      .validateFields()
      .then((values) => {
        const chosenScope = values.scopeType || 'all';
        const body: CreateCampaignPayload = {
          name: values.name,
          description: values.description,
          scope: {
            type: chosenScope,
            value: chosenScope !== 'all' ? values.scopeValue : undefined,
          },
          deadline:
            values.deadline?.toISOString?.() ??
            new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(),
          autoRevokeOnExpiry: values.autoRevokeOnExpiry ?? false,
        };
        if (values.recurring) {
          body.recurrence = {
            enabled: true,
            frequency: values.recurrenceFrequency ?? 'QUARTERLY',
          };
        }
        if (values.escalationEnabled) {
          body.escalation = {
            enabled: true,
            escalateAfterDays: values.escalateAfterDays ?? 7,
            escalateTo: values.escalateTo ?? 'MANAGER',
          };
        }
        onCreate(body);
      })
      .catch(() => {
        /* Form field validation messages render inline */
      });
  };

  return (
    <Modal
      title="Create campaign"
      open
      onOk={handleOk}
      onCancel={onCancel}
      confirmLoading={loading}
      maskClosable={!loading}
      styles={{ body: { maxHeight: '75vh', overflowY: 'auto' } }}
    >
      <Form form={form} layout="vertical">
        <Form.Item name="name" label="Name" rules={[{ required: true }]}>
          <Input placeholder="Campaign name" />
        </Form.Item>
        <Form.Item name="description" label="Description">
          <Input.TextArea placeholder="Optional description" rows={2} />
        </Form.Item>
        <Form.Item name="scopeType" label="Scope Type" initialValue="all">
          <Select options={SCOPE_OPTIONS} />
        </Form.Item>
        <Form.Item name="scopeValue" label="Scope Value">
          <Input placeholder="e.g. Sales, Engineering" disabled={scopeType === 'all'} />
        </Form.Item>
        <Form.Item name="deadline" label="Deadline" initialValue={dayjs().add(30, 'day')}>
          <DatePicker
            style={{ width: '100%' }}
            disabledDate={(current) => !!current && current.isBefore(dayjs().startOf('day'))}
          />
        </Form.Item>
        <Form.Item
          name="autoRevokeOnExpiry"
          label="Auto-revoke on expiry"
          valuePropName="checked"
          initialValue={false}
          extra="Revoked access is always removed when the campaign closes. With this on, access nobody reviewed by the deadline is removed too."
        >
          <Switch />
        </Form.Item>
        <Form.Item
          name="recurring"
          label="Recurring campaign"
          valuePropName="checked"
          initialValue={false}
        >
          <Switch />
        </Form.Item>
        <Form.Item name="recurrenceFrequency" label="Frequency" initialValue="QUARTERLY">
          <Select
            options={FREQUENCY_OPTIONS}
            placeholder="Select frequency"
            disabled={!recurring}
          />
        </Form.Item>
        <Form.Item
          name="escalationEnabled"
          label="Enable escalation"
          valuePropName="checked"
          initialValue={false}
        >
          <Switch />
        </Form.Item>
        <Form.Item name="escalateAfterDays" label="Days before escalation" initialValue={7}>
          <InputNumber
            min={1}
            max={365}
            placeholder="e.g. 7"
            style={{ width: '100%' }}
            disabled={!escalationEnabled}
          />
        </Form.Item>
        <Form.Item name="escalateTo" label="Escalate to" initialValue="MANAGER">
          <Select
            options={ESCALATE_TO_OPTIONS}
            placeholder="Manager or Admin"
            disabled={!escalationEnabled}
          />
        </Form.Item>
      </Form>
    </Modal>
  );
};
