/**
 * The Schedule tab: the tenant's daily reconciliation run (GET and PUT /reconciliation/schedule).
 *
 * A scheduled run starts with nobody watching. It records drifts and corrects nothing, and it
 * starts orphan cleanups, which disable accounts after the grace period, only when the second
 * switch is on. Each switch says what a scheduled run does; turning either on asks first, the
 * second with the number of orphan accounts it concerns (Safety Rule 6). Operators read the
 * setting, a policy-admin changes it.
 */
import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Alert,
  App,
  Button,
  Card,
  Col,
  Form,
  Input,
  InputNumber,
  Row,
  Select,
  Skeleton,
  Space,
  Switch,
  Tag,
  Typography,
} from 'antd';
import { SaveOutlined } from '@ant-design/icons';
import {
  useReconciliationSchedule,
  useUpdateReconciliationSchedule,
} from '@api/reconciliation-schedule-api';
import { fetchOrphanStats } from '@api/reconciliation-api';
import { usePermission } from '../../auth';
import { relativeTimeNullable } from '../../utils/date-helpers';
import type {
  IReconciliationSchedule,
  IReconciliationScheduleSettings,
} from '../../interfaces/reconciliation.interface';
import { apiErrorMessage } from '../dead-letter/dead-letter-labels';

const { Text, Paragraph } = Typography;

const SCHEDULE_HELP =
  'A scheduled run compares every identity with its accounts and records the drifts it finds. ' +
  'It corrects nothing and deletes nothing. Corrections stay with a person: Correct or Auto-Fix ' +
  'on the Drift dashboard, or Run daily reconciliation.';

const ORPHANS_OFF_HELP =
  'Off: a scheduled run lists the orphan accounts it finds on the Orphaned accounts tab and does ' +
  'nothing else to them. No account is disabled until a person starts its cleanup: Run daily ' +
  'reconciliation starts it for every listed orphan; Adopt or Delete on the Orphaned accounts ' +
  'tab, or Ignore on the Drift dashboard, decide one account.';

const ORPHANS_ON_HELP =
  'On: every orphan account a scheduled run finds, and every one listed without a cleanup, ' +
  'enters the cleanup without anyone looking first. The account is disabled after the grace ' +
  'period (30 days by default) unless someone adopts or ignores it before. Nothing is deleted ' +
  'without a person.';

const TIME_HELP =
  'The run starts at this time in the chosen time zone. On the day the clocks go forward, a time ' +
  'inside the skipped hour does not exist and that day has no run. On the day the clocks go ' +
  'back, a time inside the repeated hour comes twice: the second start is skipped while the ' +
  'first run is open, otherwise that day has two runs. UTC has no such days.';

const ALERT_HELP =
  'At most one mail per run, on every day the run reaches a threshold (open drifts count, those ' +
  'of earlier runs too; drifts an admin ignored do not), to an address that belongs to an admin ' +
  'user or an identity of this tenant.';

/** HH:mm, 00:00 to 23:59: the rule the API checks. */
const TIME_OF_DAY = /^([01]\d|2[0-3]):[0-5]\d$/;

interface FormValues extends Omit<IReconciliationScheduleSettings, 'notifyEmail'> {
  notifyEmail?: string;
}

/** UTC, the stored zone and every zone the browser knows, each once. */
function timeZoneOptions(stored: string) {
  const intl = Intl as unknown as { supportedValuesOf?: (key: string) => string[] };
  const known =
    typeof intl.supportedValuesOf === 'function' ? intl.supportedValuesOf('timeZone') : [];
  return [...new Set(['UTC', stored, ...known])].map((zone) => ({ value: zone, label: zone }));
}

/** The PUT body: the whole setting, without an empty address. */
function toBody(values: FormValues): IReconciliationScheduleSettings {
  const notifyEmail = values.notifyEmail?.trim();
  return {
    enabled: values.enabled,
    startOrphanCleanups: values.startOrphanCleanups,
    timeOfDay: values.timeOfDay.trim(),
    timeZone: values.timeZone,
    notifyOnDrift: values.notifyOnDrift,
    ...(notifyEmail ? { notifyEmail } : {}),
    maxDriftsBeforeAlert: values.maxDriftsBeforeAlert,
    criticalDriftAlertThreshold: values.criticalDriftAlertThreshold,
  };
}

/** The next run in the schedule's own time zone, or as the browser shows it. */
function nextRun(iso: string, timeZone: string): string {
  const date = new Date(iso);
  try {
    return `${date.toLocaleString(undefined, { timeZone, dateStyle: 'medium', timeStyle: 'short' })} (${timeZone})`;
  } catch {
    return date.toLocaleString();
  }
}

/** Whether Temporal runs the schedule of a setting that is on. */
const ScheduleState: React.FC<{ setting: IReconciliationSchedule }> = ({ setting }) => {
  if (!setting.enabled) return <Text type="secondary">No run is scheduled.</Text>;
  const { state, note, nextRunAt } = setting.schedule;
  if (state === 'active') {
    return (
      <Text>
        {nextRunAt
          ? `Next run: ${nextRun(nextRunAt, setting.timeZone)}`
          : 'Next run: not known yet'}
      </Text>
    );
  }
  const message =
    state === 'paused'
      ? 'The schedule is paused in Temporal: no scheduled run starts.'
      : state === 'absent'
        ? 'Temporal has no schedule for this setting: no scheduled run starts. Save the setting again.'
        : 'Whether Temporal runs the schedule could not be read.';
  return (
    <Alert
      type="warning"
      showIcon
      message={message}
      description={note ? `Temporal's note: ${note}` : undefined}
    />
  );
};

export const ReconciliationSchedule: React.FC = () => {
  const { message, modal } = App.useApp();
  const [form] = Form.useForm<FormValues>();
  const { data: setting, isLoading, isError } = useReconciliationSchedule();
  const update = useUpdateReconciliationSchedule();
  const canEdit = usePermission('policy-admin');
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  const cleanupsOn = Form.useWatch('startOrphanCleanups', form);
  const zones = useMemo(() => timeZoneOptions(setting?.timeZone ?? 'UTC'), [setting?.timeZone]);

  useEffect(() => {
    if (setting && !form.isFieldsTouched()) {
      form.setFieldsValue({ ...setting, notifyEmail: setting.notifyEmail ?? '' });
    }
  }, [setting, form]);

  if (isLoading) return <Skeleton active paragraph={{ rows: 6 }} />;
  if (isError || !setting) {
    return <Alert type="error" showIcon message="Could not load the reconciliation schedule" />;
  }

  /** Opens a confirmation and answers whether it was accepted. */
  const ask = (title: string, content: React.ReactNode, okText: string, danger = false) =>
    new Promise<boolean>((resolve) => {
      modal.confirm({
        title,
        content,
        okText,
        okButtonProps: danger ? { danger: true } : undefined,
        cancelText: 'Cancel',
        onOk: () => resolve(true),
        onCancel: () => resolve(false),
      });
    });

  const confirmScheduleOn = (body: IReconciliationScheduleSettings) =>
    ask(
      'Run a reconciliation every day?',
      <Space direction="vertical" size="small">
        <Text>
          A run starts every day at {body.timeOfDay} ({body.timeZone}). It compares every identity
          with its accounts, records drifts and corrects none.
        </Text>
        <Text>
          {body.startOrphanCleanups
            ? 'Orphan accounts it finds, and every one listed without a cleanup, enter the cleanup without anyone looking first: disabled after the grace period unless adopted or ignored.'
            : 'Orphan accounts it finds are listed on the Orphaned accounts tab; it does nothing else to them.'}
        </Text>
        <Text type="secondary">A start is skipped while another run is open.</Text>
      </Space>,
      'Turn on',
    );

  const confirmCleanupsOn = async () => {
    const count = await fetchOrphanStats()
      .then((stats) => stats.withoutCleanup)
      .catch(() => undefined);
    const listed =
      typeof count === 'number'
        ? `${count} orphan accounts are listed without a cleanup now.`
        : 'The number of orphan accounts listed without a cleanup could not be read.';
    return ask(
      'Let scheduled runs start orphan cleanups?',
      <Paragraph style={{ marginBottom: 0 }}>
        {listed} From the next scheduled run on, each of them, and every orphan account a scheduled
        run finds, is disabled after the grace period unless someone adopts or ignores it first.
      </Paragraph>,
      'Let them start',
      true,
    );
  };

  const save = async (values: FormValues) => {
    if (savingRef.current) return;
    savingRef.current = true;
    setSaving(true);
    try {
      const body = toBody(values);
      if (!setting.enabled && body.enabled && !(await confirmScheduleOn(body))) return;
      if (
        !setting.startOrphanCleanups &&
        body.startOrphanCleanups &&
        !(await confirmCleanupsOn())
      ) {
        return;
      }
      await update.mutateAsync(body);
      form.setFieldsValue({ ...body, notifyEmail: body.notifyEmail ?? '' });
      message.success('Reconciliation schedule saved');
    } catch (err) {
      message.error(apiErrorMessage(err, 'Could not save the reconciliation schedule'));
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  };

  return (
    <Card
      title="Daily reconciliation"
      size="small"
      extra={
        <Space size="small">
          <Tag color={setting.enabled ? 'green' : 'default'}>{setting.enabled ? 'On' : 'Off'}</Tag>
          {setting.configured ? (
            <Text type="secondary">
              {`Last changed ${relativeTimeNullable(setting.updatedAt ?? null)}${setting.updatedBy ? ` by ${setting.updatedBy}` : ''}`}
            </Text>
          ) : (
            <Text type="secondary">Using the defaults</Text>
          )}
        </Space>
      }
    >
      <div style={{ marginBottom: 16 }}>
        <ScheduleState setting={setting} />
      </div>
      <Form<FormValues>
        form={form}
        layout="vertical"
        initialValues={{ ...setting, notifyEmail: setting.notifyEmail ?? '' }}
        onFinish={save}
        disabled={!canEdit}
        requiredMark={false}
      >
        <Form.Item
          name="enabled"
          label="Run a reconciliation every day"
          valuePropName="checked"
          extra={SCHEDULE_HELP}
        >
          <Switch />
        </Form.Item>
        <Form.Item
          name="startOrphanCleanups"
          label="Let scheduled runs start orphan cleanups"
          valuePropName="checked"
          extra={cleanupsOn ? ORPHANS_ON_HELP : ORPHANS_OFF_HELP}
        >
          <Switch />
        </Form.Item>
        <Row gutter={16}>
          <Col xs={24} md={8}>
            <Form.Item
              name="timeOfDay"
              label="Time of day (HH:mm, 24 hours)"
              rules={[
                { required: true, message: 'Required' },
                { pattern: TIME_OF_DAY, message: 'A time as HH:mm, 00:00 to 23:59' },
              ]}
            >
              <Input placeholder="05:00" maxLength={5} />
            </Form.Item>
          </Col>
          <Col xs={24} md={16}>
            <Form.Item
              name="timeZone"
              label="Time zone"
              rules={[{ required: true, message: 'Required' }]}
            >
              <Select showSearch options={zones} optionFilterProp="label" />
            </Form.Item>
          </Col>
        </Row>
        <Paragraph type="secondary">{TIME_HELP}</Paragraph>
        <Row gutter={16}>
          <Col xs={24} md={6}>
            <Form.Item name="notifyOnDrift" label="Alert on drift" valuePropName="checked">
              <Switch />
            </Form.Item>
          </Col>
          <Col xs={24} md={18}>
            <Form.Item
              name="notifyEmail"
              label="Alert mail to"
              rules={[{ type: 'email', message: 'An email address' }]}
            >
              <Input placeholder="admin@example.com" maxLength={320} />
            </Form.Item>
          </Col>
          <Col xs={24} md={12}>
            <Form.Item
              name="maxDriftsBeforeAlert"
              label="Alert at this many drifts (0: off)"
              rules={[{ required: true, message: 'Required' }]}
            >
              <InputNumber min={0} max={10000} precision={0} style={{ width: '100%' }} />
            </Form.Item>
          </Col>
          <Col xs={24} md={12}>
            <Form.Item
              name="criticalDriftAlertThreshold"
              label="Alert at this many critical drifts (0: off)"
              rules={[{ required: true, message: 'Required' }]}
            >
              <InputNumber min={0} max={10000} precision={0} style={{ width: '100%' }} />
            </Form.Item>
          </Col>
        </Row>
        <Paragraph type="secondary">{ALERT_HELP}</Paragraph>
        {canEdit && (
          <Button
            type="primary"
            htmlType="submit"
            icon={<SaveOutlined />}
            loading={saving || update.isPending}
            disabled={saving || update.isPending}
          >
            Save schedule
          </Button>
        )}
      </Form>
    </Card>
  );
};
