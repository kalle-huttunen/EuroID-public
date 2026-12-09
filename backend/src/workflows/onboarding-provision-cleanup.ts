/**
 * Onboarding per-target failure cleanup (writeback of any created Entra account, target status
 * ERROR, and circuit breaker outcome recording), executed in a non-cancellable scope behind
 * NON_CANCELLABLE_CLEANUP_PATCH so cancelling mid-provisioning never drops error state.
 *
 * Workflow code: bundled into onboardingWorkflow, so it must stay deterministic.
 */
import { CancellationScope, log } from '@temporalio/workflow';
import { isPatched } from './workflow-versioning';
import { createdEntraAccount } from './entra-created-account';
import { reasonOf } from './mover-access';
import { normalizeTargetSystemForWriteback } from './onboarding-target-operations';
import type { IdentityActivities } from '../activities/identity.activities';
import type { PipelineActivities } from '../activities/pipeline.activities';
import type { WritebackActivities } from '../activities/writeback.activities';

const ENTRA_CREATED_WRITEBACK_PATCH = 'onboarding:entra-created-account-writeback';
const NON_CANCELLABLE_CLEANUP_PATCH = 'onboarding:non-cancellable-cleanup';

export interface OnboardingFailureCleanupParams {
  err: unknown;
  system: string;
  identityId?: string | null;
  wasFirstProvision: boolean;
  tenantId: string;
  correlationId: string;
  writebackToIdentity: WritebackActivities['writebackToIdentity'];
  setProvisioningStatus: IdentityActivities['setProvisioningStatus'];
  recordProvisioningOutcome: PipelineActivities['recordProvisioningOutcome'];
}

/** Record Entra created-account writeback (if applicable), ERROR status, and circuit outcome. */
export async function recordOnboardingTargetFailure(
  params: OnboardingFailureCleanupParams,
): Promise<void> {
  const {
    err,
    system,
    identityId,
    wasFirstProvision,
    tenantId,
    correlationId,
    writebackToIdentity,
    setProvisioningStatus,
    recordProvisioningOutcome,
  } = params;
  const message = reasonOf(err);
  log.error(`Provisioning to ${system} failed: ${message}`);

  const cleanup = async () => {
    const created = wasFirstProvision ? createdEntraAccount(err) : undefined;
    if (identityId && created && isPatched(ENTRA_CREATED_WRITEBACK_PATCH)) {
      try {
        await writebackToIdentity(
          identityId,
          normalizeTargetSystemForWriteback(system),
          created,
          tenantId,
          correlationId,
        );
      } catch (writebackErr: unknown) {
        const reason = writebackErr instanceof Error ? writebackErr.message : writebackErr;
        log.error(`Writeback of the account ${system} created failed: ${reason}`);
      }
    }
    if (identityId) {
      await setProvisioningStatus(
        identityId,
        system,
        'ERROR',
        message,
        tenantId,
        undefined,
        undefined,
        correlationId,
      );
    }
    await recordProvisioningOutcome(tenantId, false, correlationId);
  };

  if (isPatched(NON_CANCELLABLE_CLEANUP_PATCH)) {
    await CancellationScope.nonCancellable(cleanup);
  } else {
    await cleanup();
  }
}
