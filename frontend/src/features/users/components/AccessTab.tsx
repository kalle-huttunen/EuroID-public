/**
 * AccessTab – calculated entitlements for an identity.
 * Shows expired access the expiry run could not remove (ExpiredAccessPanel, only when there is
 * some), linked admin accounts (PAM) and, for an operator, what they are granted and hold
 * (LinkedAdminAccessPanel, read from the targets only on request), "Re-evaluate access" (preview,
 * then the mover workflow;
 * AccessReevaluationPanel), access revoked in access reviews that the policies no longer grant
 * (ReviewExclusionsPanel, only when there is some) and entitlements when endpoints exist.
 */

import React, { useState } from 'react';
import { App, Table, Typography, Skeleton, Space, Tag, Button, Modal, Select } from 'antd';
import { EmptyState } from '../../../components/common/EmptyState';
import { PlusOutlined, SafetyCertificateOutlined } from '@ant-design/icons';
import { useQuery } from '@tanstack/react-query';
import { axiosInstance } from '@api/data';
import { API_BASE } from '@api/constants';
import {
  useCreateLinkedAdminAccount,
  useLinkedAdminAccounts,
  type LinkedAdminAccount,
} from '@api/privileged-access-api';
import { AdminSessionTags } from '../../privileged-access/admin-session';
import {
  canActivate,
  canDeactivate,
  useAdminSessionActions,
  useMayRunAdminSession,
} from '../../privileged-access/admin-session-actions';
import { ADMIN_TIERS, mayCreateAdminTier } from '../../privileged-access/admin-tier-roles';
import { apiErrorMessage } from '../../dead-letter/dead-letter-labels';
import { useFailedExpiries } from '@api/expired-access-api';
import { useReviewExclusions } from '@api/review-exclusions-api';
import type { ColumnsType } from 'antd/es/table';
import { ErrorState } from '@shared/ErrorState';
import { AccessReevaluationPanel } from './AccessReevaluationPanel';
import { ExpiredAccessPanel } from './ExpiredAccessPanel';
import { ReviewExclusionsPanel } from './ReviewExclusionsPanel';
import { LinkedAdminAccessPanel } from './LinkedAdminAccessPanel';
import { usePermission } from '../../../auth/usePermission';
import { useAuthContext } from '../../../auth/auth-context';
import { adminTierColor } from '../../privileged-access/admin-tier-color';

const { Text } = Typography;

export interface EntitlementRow {
  id: string;
  entitlement: string;
  source: string;
  targetSystem: string;
  status: 'Active' | 'Pending' | 'Revoked';
}

export interface AccessTabProps {
  identityId: string;
  /** The identity's email: its own person may run its linked admin accounts' sessions. */
  identityEmail?: string;
}

export const AccessTab: React.FC<AccessTabProps> = ({ identityId, identityEmail }) => {
  const { message } = App.useApp();
  const { handleActivate, confirmDeactivate, pendingIds } = useAdminSessionActions();
  const mayRunSession = useMayRunAdminSession()(identityEmail);
  // Reading what the admin accounts hold calls the target systems: operator and up, and only
  // for a person with an admin account of their own (a broken link is another person's)
  const isOperator = usePermission('operator');
  const isSuperAdmin = usePermission('super-admin');
  const auth = useAuthContext();
  const signedInEmail = auth.user?.profile?.email?.toLowerCase();
  const callerRoles = (auth.user?.profile?.roles as string[] | undefined) ?? [];
  const effectiveRoles = isSuperAdmin && callerRoles.length === 0 ? ['super-admin'] : callerRoles;
  const creatableTiers = isSuperAdmin
    ? [...ADMIN_TIERS]
    : ADMIN_TIERS.filter((tier) => mayCreateAdminTier(effectiveRoles, tier));
  const isOwn = !!signedInEmail && !!identityEmail && identityEmail.toLowerCase() === signedInEmail;
  const canReadAdminAccounts = isOperator || isOwn;
  const {
    data: linkedAdmins,
    isLoading: linkedLoading,
    isError: linkedError,
    error: linkedErr,
    refetch: refetchLinked,
  } = useLinkedAdminAccounts(identityId, canReadAdminAccounts);
  const createLinkedAdmin = useCreateLinkedAdminAccount(identityId);
  const [createOpen, setCreateOpen] = useState(false);
  const [chosenTier, setChosenTier] = useState<string | undefined>();
  const existingTiers = new Set(
    (linkedAdmins ?? []).filter((la) => !la.linkedToAnotherPerson).map((la) => la.adminTier),
  );
  const openCreateModal = () => {
    const firstAvailable = creatableTiers.find((t) => !existingTiers.has(t)) ?? creatableTiers[0];
    setChosenTier(firstAvailable);
    setCreateOpen(true);
  };
  const submitCreateAdmin = async () => {
    if (!chosenTier || createLinkedAdmin.isPending) return;
    try {
      await createLinkedAdmin.mutateAsync(chosenTier);
      message.success(`Created ${chosenTier} linked admin account`);
      setCreateOpen(false);
    } catch (err) {
      message.error(apiErrorMessage(err, 'Could not create linked admin account'));
    }
  };
  const showAdminAccess =
    isOperator && (linkedAdmins ?? []).some((la) => !la.linkedToAnotherPerson);
  // The panel reads the same query; rendered only when it has something to show
  const failedExpiries = useFailedExpiries(identityId);
  const showExpired = failedExpiries.isError || (failedExpiries.data?.length ?? 0) > 0;
  const reviewExclusions = useReviewExclusions(identityId);
  const showExclusions = reviewExclusions.isError || (reviewExclusions.data?.length ?? 0) > 0;

  const { data, isLoading, isError, error, refetch } = useQuery({
    queryKey: ['identity', 'entitlements', identityId],
    queryFn: async () => {
      const res = await axiosInstance.get(`${API_BASE}/identity/${identityId}/entitlements`);
      return res.data;
    },
    retry: false,
    enabled: !!identityId,
  });

  const entitlements: EntitlementRow[] =
    data?.entitlements && Array.isArray(data.entitlements)
      ? data.entitlements.map(
          (
            e: {
              id?: string;
              entitlement?: string;
              name?: string;
              source?: string;
              policy?: string;
              targetSystem?: string;
              system?: string;
              status?: string;
            },
            i: number,
          ) => ({
            id: e.id ?? `e-${i}`,
            entitlement: e.entitlement ?? e.name ?? '—',
            source: e.source ?? e.policy ?? '—',
            targetSystem: e.targetSystem ?? e.system ?? '—',
            status: (e.status ?? 'Active') as EntitlementRow['status'],
          }),
        )
      : [];

  const columns: ColumnsType<EntitlementRow> = [
    { title: 'Entitlement', dataIndex: 'entitlement', key: 'entitlement' },
    { title: 'Source', dataIndex: 'source', key: 'source' },
    { title: 'Target System', dataIndex: 'targetSystem', key: 'targetSystem' },
    {
      title: 'Status',
      dataIndex: 'status',
      key: 'status',
      render: (status: string) => (
        <Tag color={status === 'Active' ? 'green' : status === 'Revoked' ? 'red' : 'blue'}>
          {status}
        </Tag>
      ),
    },
  ];

  const useVirtual = entitlements.length > 100;

  return (
    <Space direction="vertical" size="middle" style={{ width: '100%' }}>
      {showExpired && <ExpiredAccessPanel identityId={identityId} />}
      {linkedError ? (
        <ErrorState
          compact
          title="Linked admin accounts could not be loaded"
          error={linkedErr}
          onRetry={() => refetchLinked()}
        />
      ) : !linkedLoading &&
        ((linkedAdmins && linkedAdmins.length > 0) || creatableTiers.length > 0) ? (
        <>
          <div
            style={{
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              flexWrap: 'wrap',
              gap: 8,
            }}
          >
            <Text strong>
              <SafetyCertificateOutlined /> Linked Admin Accounts
            </Text>
            {creatableTiers.length > 0 && (
              <Button size="small" icon={<PlusOutlined />} onClick={openCreateModal}>
                Create admin account
              </Button>
            )}
          </div>
          {linkedAdmins && linkedAdmins.length > 0 && (
            <Table
              size="small"
              rowKey="identityId"
              pagination={false}
              scroll={{ x: 'max-content' }}
              dataSource={linkedAdmins}
              columns={[
                { title: 'Admin ID', dataIndex: 'identityId', key: 'identityId', ellipsis: true },
                {
                  title: 'Tier',
                  dataIndex: 'adminTier',
                  key: 'adminTier',
                  render: (t: string) => <Tag color={adminTierColor(t)}>{t || 'UNTIERED'}</Tag>,
                },
                {
                  title: 'Session',
                  dataIndex: 'status',
                  key: 'status',
                  render: (_: string, r: LinkedAdminAccount) =>
                    r.linkedToAnotherPerson ? (
                      <Tag color="warning">Linked to another person&apos;s admin account</Tag>
                    ) : (
                      <AdminSessionTags session={r} />
                    ),
                },
                {
                  title: 'Actions',
                  key: 'actions',
                  // A broken link (another person's admin account) offers no session
                  render: (_: unknown, r: LinkedAdminAccount) =>
                    !mayRunSession || r.linkedToAnotherPerson ? null : (
                      <Space>
                        {canActivate(r.status) && (
                          <Button
                            type="link"
                            size="small"
                            onClick={() => handleActivate(r.identityId)}
                            loading={pendingIds.has(r.identityId)}
                            disabled={pendingIds.has(r.identityId)}
                          >
                            Activate
                          </Button>
                        )}
                        {canDeactivate(r.status) && (
                          <Button
                            type="link"
                            size="small"
                            danger
                            onClick={() => confirmDeactivate(r.identityId, r.adminTier)}
                            loading={pendingIds.has(r.identityId)}
                            disabled={pendingIds.has(r.identityId)}
                          >
                            Deactivate
                          </Button>
                        )}
                      </Space>
                    ),
                },
              ]}
              locale={{
                emptyText: (
                  <EmptyState
                    title="No linked admin accounts"
                    description="This identity has no privileged access accounts."
                  />
                ),
              }}
            />
          )}
        </>
      ) : null}
      {createOpen && (
        <Modal
          title="Create linked admin account"
          open
          okText="Create account"
          confirmLoading={createLinkedAdmin.isPending}
          maskClosable={!createLinkedAdmin.isPending}
          cancelButtonProps={{ disabled: createLinkedAdmin.isPending }}
          destroyOnHidden
          onOk={submitCreateAdmin}
          onCancel={() => {
            if (!createLinkedAdmin.isPending) setCreateOpen(false);
          }}
        >
          <Space direction="vertical" style={{ width: '100%' }}>
            <Text>Select the admin tier allowed for your role:</Text>
            <Select
              aria-label="Admin tier"
              value={chosenTier}
              onChange={setChosenTier}
              style={{ width: '100%' }}
              options={creatableTiers.map((tier) => ({
                value: tier,
                label: tier,
                disabled: existingTiers.has(tier),
              }))}
            />
          </Space>
        </Modal>
      )}
      {showAdminAccess && <LinkedAdminAccessPanel identityId={identityId} />}
      <AccessReevaluationPanel identityId={identityId} />
      {showExclusions && <ReviewExclusionsPanel identityId={identityId} />}
      <Text strong>Entitlements</Text>
      {isLoading ? (
        <Skeleton active paragraph={{ rows: 4 }} />
      ) : isError ? (
        <ErrorState
          compact
          title="Could not load entitlements"
          error={error}
          onRetry={() => refetch()}
        />
      ) : (
        <Table<EntitlementRow>
          size="small"
          rowKey="id"
          pagination={false}
          dataSource={entitlements}
          columns={columns}
          virtual={useVirtual}
          scroll={useVirtual ? { x: 'max-content', y: 400 } : { x: 'max-content' }}
          locale={{
            emptyText: (
              <EmptyState
                title="No entitlements"
                description="Entitlements will appear once policies are evaluated."
              />
            ),
          }}
        />
      )}
    </Space>
  );
};
