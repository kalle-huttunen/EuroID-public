/**
 * PolicyEngineStudio - Main Container Component
 *
 * Orchestrates all Policy Engine views:
 * 1. Policy List (dashboard) - Default view
 * 2. Policy Editor (visual builder) - When editing/creating
 * 3. Policy Preview (impact analysis) - Before activation
 * 4. Role Bundle Manager - Accessible from editor
 *
 * This replaces the simple policy table in ConfigDrawer's Policy Engine tab.
 * Now wired to real backend API at /api/v1/policy.
 */

import React, { useState } from 'react';
import { Space, Segmented, notification } from 'antd';
import { UnorderedListOutlined, AppstoreOutlined, TeamOutlined } from '@ant-design/icons';
import { Policy, RoleBundle } from './types';
import { PolicyList } from './PolicyList';
import { PolicyEditor } from './PolicyEditor';
import { PolicyPreview } from './PolicyPreview';
import { RoleBundleManager } from './RoleBundleManager';
import { GroupListView } from './GroupListView';
import { useSimulatePolicy, useCreatePolicy, useUpdatePolicy } from '@api/policy-api';
import { usePermission } from '../../auth';
import { apiErrorMessage } from '../../features/dead-letter/dead-letter-labels';

type View = 'list' | 'editor' | 'preview' | 'bundles' | 'groups';

export interface SimulationResult {
  totalUsers: number;
  matchedCount: number;
  matchPercentage: number;
  matchedUsers: Array<{
    id: string;
    firstName: string;
    lastName: string;
    email: string;
    department: string;
    jobTitle: string;
    employmentType: string;
    location: string;
    status: string;
  }>;
  actionsBySystem: Record<string, number>;
  totalOperations: number;
}

export const PolicyEngineStudio: React.FC = () => {
  const canEditPolicy = usePermission('policy-admin');
  const [currentView, setCurrentView] = useState<View>('list');
  const [selectedPolicy, setSelectedPolicy] = useState<Policy | null>(null);
  const [draftPolicy, setDraftPolicy] = useState<Partial<Policy> | null>(null);
  const [previewSource, setPreviewSource] = useState<'list' | 'editor'>('list');
  const [previewPolicy, setPreviewPolicy] = useState<Partial<Policy> | null>(null);
  const [simulationResult, setSimulationResult] = useState<SimulationResult | null>(null);
  const [activeSegment, setActiveSegment] = useState<string>('policies');
  const [refreshKey, setRefreshKey] = useState(0);
  const [pendingSavePolicy, setPendingSavePolicy] = useState<Partial<Policy> | null>(null);
  const [api, contextHolder] = notification.useNotification();

  const simulateMutation = useSimulatePolicy();
  const createMutation = useCreatePolicy();
  const updateMutation = useUpdatePolicy();

  const handleEditPolicy = (policy: Policy) => {
    setSelectedPolicy(policy);
    setDraftPolicy(null);
    setCurrentView('editor');
  };

  const handleCreatePolicy = () => {
    setSelectedPolicy(null);
    setDraftPolicy(null);
    setCurrentView('editor');
  };

  const handlePreviewPolicy = async (
    policy: Policy | Partial<Policy>,
    source: 'list' | 'editor' = 'list',
  ) => {
    setPreviewSource(source);
    if (source === 'editor') {
      setDraftPolicy(policy);
    }
    setPreviewPolicy(policy);
    setCurrentView('preview');

    const policyWithId = policy as Policy & { _id?: string };
    const payload =
      source === 'list' && (policyWithId._id || policyWithId.id)
        ? { policyId: policyWithId._id || policyWithId.id }
        : { policy };

    simulateMutation.mutate(payload, {
      onSuccess: (data) => setSimulationResult(data),
      onError: (err) => {
        api.error({
          message: 'Simulation failed',
          description: apiErrorMessage(err, 'Could not simulate this policy.'),
          placement: 'top',
        });
        setSimulationResult(null);
      },
    });
  };

  /**
   * Save now triggers a simulation first, showing the preview for confirmation.
   * The actual persist happens in handleConfirmSave.
   */
  const handleSavePolicy = async (policy: Partial<Policy>) => {
    setPreviewSource('editor');
    setDraftPolicy(policy);
    setPendingSavePolicy(policy);
    setPreviewPolicy(policy);
    setCurrentView('preview');

    simulateMutation.mutate(
      { policy },
      {
        onSuccess: (data) => setSimulationResult(data),
        onError: (err) => {
          api.warning({
            message: 'Simulation unavailable',
            description: apiErrorMessage(
              err,
              'Could not run simulation. You can still confirm the save.',
            ),
            placement: 'top',
          });
          setSimulationResult(null);
        },
      },
    );
  };

  /** Called from PolicyPreview when the user clicks "Confirm and Save". */
  const handleConfirmSave = async () => {
    if (!pendingSavePolicy) return;
    const policy = pendingSavePolicy;

    const selectedWithId = selectedPolicy as (Policy & { _id?: string }) | null;
    const existingId = selectedWithId?.id || selectedWithId?._id;

    try {
      if (existingId) {
        await updateMutation.mutateAsync({ id: existingId, policy });
      } else {
        await createMutation.mutateAsync(policy);
      }
      api.success({
        message: 'Policy Saved',
        description: `"${policy.name}" has been saved successfully.`,
        placement: 'top',
      });
      setCurrentView('list');
      setSelectedPolicy(null);
      setDraftPolicy(null);
      setPendingSavePolicy(null);
      setRefreshKey((k) => k + 1);
    } catch (err) {
      api.error({
        message: 'Save failed',
        description: apiErrorMessage(err, 'Could not save the policy.'),
        placement: 'top',
      });
    }
  };

  const handleCancelEdit = () => {
    setCurrentView('list');
    setSelectedPolicy(null);
    setDraftPolicy(null);
  };

  const handleBackFromPreview = () => {
    setPendingSavePolicy(null);
    if (previewSource === 'editor') {
      setCurrentView('editor');
    } else {
      setCurrentView('list');
    }
  };

  const handleApplyBundle = (bundle: RoleBundle) => {
    setSelectedPolicy(null);
    setDraftPolicy({
      name: `${bundle.name} Policy`,
      description: bundle.description,
      priority: 3,
      risk: 'Low',
      status: 'draft',
      conditionGroups: [
        {
          id: `cg-${crypto.randomUUID().slice(0, 8)}`,
          join: 'AND',
          conditions: [],
        },
      ],
      actions: [],
      tags: [],
      roleBundleId: bundle.id,
    });
    setCurrentView('editor');
  };

  const handleSegmentChange = (value: string | number) => {
    const val = String(value);
    setActiveSegment(val);
    if (val === 'policies') {
      setCurrentView('list');
    } else if (val === 'bundles') {
      setCurrentView('bundles');
    } else if (val === 'groups') {
      setCurrentView('groups');
    }
  };

  return (
    <Space direction="vertical" style={{ width: '100%' }} size="middle">
      {contextHolder}

      {/* Navigation - only show when not in editor/preview */}
      {(currentView === 'list' || currentView === 'bundles' || currentView === 'groups') && (
        <Segmented
          value={activeSegment}
          onChange={handleSegmentChange}
          options={[
            {
              value: 'policies',
              label: (
                <Space>
                  <UnorderedListOutlined /> Policies
                </Space>
              ),
            },
            {
              value: 'groups',
              label: (
                <Space>
                  <TeamOutlined /> Group List
                </Space>
              ),
            },
            {
              value: 'bundles',
              label: (
                <Space>
                  <AppstoreOutlined /> Role Bundles
                </Space>
              ),
            },
          ]}
          block
          style={{ marginBottom: 4 }}
        />
      )}

      {/* Views */}
      {currentView === 'list' && (
        <PolicyList
          key={refreshKey}
          onEditPolicy={handleEditPolicy}
          onPreviewPolicy={(p) => handlePreviewPolicy(p, 'list')}
          onCreatePolicy={handleCreatePolicy}
        />
      )}

      {currentView === 'editor' && (
        <PolicyEditor
          policy={draftPolicy ?? selectedPolicy}
          readOnly={!canEditPolicy}
          onSave={handleSavePolicy}
          onCancel={handleCancelEdit}
          onPreview={(p) => handlePreviewPolicy(p, 'editor')}
        />
      )}

      {currentView === 'preview' && previewPolicy && (
        <PolicyPreview
          policy={previewPolicy}
          simulationResult={simulationResult}
          simulationLoading={simulateMutation.isPending}
          onBack={handleBackFromPreview}
          backLabel={previewSource === 'editor' ? 'Back to Editor' : 'Back to Policies'}
          onConfirmSave={pendingSavePolicy ? handleConfirmSave : undefined}
        />
      )}

      {currentView === 'groups' && <GroupListView />}

      {currentView === 'bundles' && <RoleBundleManager onApplyBundle={handleApplyBundle} />}
    </Space>
  );
};
