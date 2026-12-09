/**
 * Connector-queue activities of the backfilled access baseline check, registered on the Entra ID,
 * AD, Okta and SCIM queues by worker.ts through baselineAccessQueueActivities:
 * - readHeldAccess: which of the planned candidates the identity's account holds
 *   (MoverHeldAccessService). It changes nothing.
 * - removeHeldAccess: the removals a policy-admin approved and a fresh check still found. Entra ID
 *   goes through the entitlement-only path of access requests (EntraEntitlementChanges): no
 *   attribute is written and no account is created. AD, Okta and SCIM go through the mover's
 *   applier, which changes group memberships only. A task holding anything but removals is
 *   refused.
 *
 * Only ids travel through workflow history: the activities read the identity and its account
 * themselves. Failures are classified and masked as the mover's (deprovision-failure.ts).
 */
import { Injectable, Logger } from '@nestjs/common';
import { ApplicationFailure } from '@temporalio/common';
import { withTenantContext } from '@infrastructure/multi-tenancy/tenant-context.helper';
import { QUEUE_NAMES } from '@infrastructure/temporal/task-queue.config';
import { validateActivityContext } from '@shared/utils/activity-context';
import type { HeldAccessResult, HeldAccessTask } from '@shared/types/baseline-check';
import {
  MOVER_CONNECTORS,
  type MoverAccessResult,
  type MoverAccessTask,
} from '@shared/types/mover';
import type { ProvisioningIntent } from '@shared/interfaces/provisioning.interface';
import { IdentityService } from '../modules/identity/identity.service';
import { MoverHeldAccessService } from '../modules/mover/mover-held-access.service';
import { MoverTargetAccessService } from '../modules/mover/mover-target-access.service';
import { asDeprovisionFailure, DEPROVISION_REJECTED } from './deprovision-failure';
import { EntraEntitlementChanges } from './entra-entitlement-changes';

const gone = () =>
  ApplicationFailure.nonRetryable('The identity no longer exists in the Hub', DEPROVISION_REJECTED);

@Injectable()
export class BaselineAccessActivities {
  private readonly logger = new Logger(BaselineAccessActivities.name);

  constructor(
    private readonly identityService: IdentityService,
    private readonly reader: MoverHeldAccessService,
    private readonly targets: MoverTargetAccessService,
    private readonly entraChanges: EntraEntitlementChanges,
  ) {}

  /**
   * The task's candidates the identity's account holds. A target that cannot be read fails: a
   * client error at once, anything else retried per CONNECTOR_RETRY, a 429 after its
   * retry-after. It is never answered as an account that holds nothing.
   */
  async readHeldAccess(
    task: HeldAccessTask,
    tenantId: string,
    correlationId?: string,
  ): Promise<HeldAccessResult> {
    validateActivityContext({ tenantId, correlationId });
    return withTenantContext(
      tenantId,
      async () => {
        const identity = await this.identityService.findIdentityById(task.identityId);
        if (!identity) throw gone();
        try {
          const result = await this.reader.held(
            task.connector,
            identity,
            task.candidates,
            tenantId,
          );
          this.logger.log(
            `[Baseline] ${task.connector}, identity ${task.identityId}: ` +
              `${result.held.length} of ${task.candidates.length} candidates held, ` +
              `${result.unreadable.length} unreadable`,
          );
          return result;
        } catch (e: unknown) {
          throw asDeprovisionFailure(task.connector, e);
        }
      },
      { correlationId },
    );
  }

  /**
   * Remove the task's entitlements (removals only, by the id the target answered) from the
   * identity's account. A change the target refuses, or an account that cannot be found, fails
   * without retry and names the reason.
   */
  async removeHeldAccess(
    task: MoverAccessTask,
    tenantId: string,
    correlationId?: string,
  ): Promise<MoverAccessResult> {
    validateActivityContext({ tenantId, correlationId });
    const notRemoval = task.operations.find((op) => op.action !== 'remove');
    if (notRemoval) {
      throw ApplicationFailure.nonRetryable(
        `The baseline check only removes access: ${notRemoval.action} ${notRemoval.type} ` +
          `${notRemoval.targetId} refused`,
        DEPROVISION_REJECTED,
      );
    }
    return withTenantContext(
      tenantId,
      async () => {
        const result =
          task.connector === 'entra'
            ? await this.removeInEntra(task)
            : await this.removeWithApplier(task, tenantId, correlationId);
        this.logger.log(
          `[Baseline] ${task.connector}, identity ${task.identityId}: ${result.changed} removed, ` +
            `${result.unchanged} already gone`,
        );
        return result;
      },
      { correlationId },
    );
  }

  private async removeInEntra(task: MoverAccessTask): Promise<MoverAccessResult> {
    const outcome = await this.entraChanges.change(
      task.identityId,
      task.operations as ProvisioningIntent['operations'],
    );
    switch (outcome.status) {
      case 'changed':
        return {
          changed: outcome.operations.filter((op) => op.outcome === 'applied').length,
          unchanged: outcome.operations.filter((op) => op.outcome !== 'applied').length,
        };
      case 'refused':
        throw ApplicationFailure.nonRetryable(outcome.reason, DEPROVISION_REJECTED);
      case 'no-account':
        throw ApplicationFailure.nonRetryable(
          outcome.recorded
            ? 'entra: the Entra ID account recorded for the identity no longer exists'
            : 'entra: no Entra ID account is recorded or found for the identity',
          DEPROVISION_REJECTED,
        );
    }
  }

  private async removeWithApplier(
    task: MoverAccessTask,
    tenantId: string,
    correlationId?: string,
  ): Promise<MoverAccessResult> {
    const identity = await this.identityService.findIdentityById(task.identityId);
    if (!identity) throw gone();
    try {
      return await this.targets.apply(
        task.connector,
        identity,
        task.operations,
        tenantId,
        correlationId,
      );
    } catch (e: unknown) {
      throw asDeprovisionFailure(task.connector, e);
    }
  }
}

/**
 * readHeldAccess and removeHeldAccess for each connector queue they run on, keyed by queue name.
 * worker.ts adds these to the queue's plugin activities, so the queue the workflow calls is the
 * queue that registers the activity.
 */
export function baselineAccessQueueActivities(
  activities: BaselineAccessActivities,
): Record<string, Pick<BaselineAccessActivities, 'readHeldAccess' | 'removeHeldAccess'>> {
  const onQueue = {
    readHeldAccess: activities.readHeldAccess.bind(activities),
    removeHeldAccess: activities.removeHeldAccess.bind(activities),
  };
  return Object.fromEntries(MOVER_CONNECTORS.map((c) => [QUEUE_NAMES[c], onQueue]));
}
