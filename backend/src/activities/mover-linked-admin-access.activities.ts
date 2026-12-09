/**
 * Temporal activity that removes a mover run's privileged removals from one linked admin
 * account in one target system (LinkedAdminAccessService: entitlements only, no account, no
 * attribute, no enabled state). It runs on each connector's own queue (provisioning-entra, -ad,
 * -okta, -scim), registered there by worker.ts through moverLinkedAdminAccessQueueActivities,
 * like applyMoverAccess.
 *
 * Only ids travel through workflow history (MoverAdminAccessTask). An answer that says the
 * target has no such account (`accountGone`) is returned as it is: it is no failure. Failures are
 * classified for Temporal with emails and the names in LDAP DNs masked (asDeprovisionFailure).
 */
import { Injectable, Logger } from '@nestjs/common';
import { withTenantContext } from '@infrastructure/multi-tenancy/tenant-context.helper';
import { QUEUE_NAMES } from '@infrastructure/temporal/task-queue.config';
import { validateActivityContext } from '@shared/utils/activity-context';
import {
  MOVER_CONNECTORS,
  type MoverAdminAccessResult,
  type MoverAdminAccessTask,
} from '@shared/types/mover';
import { LinkedAdminAccessService } from '../modules/mover/linked-admin-access.service';
import { asDeprovisionFailure } from './deprovision-failure';

@Injectable()
export class MoverLinkedAdminAccessActivities {
  private readonly logger = new Logger(MoverLinkedAdminAccessActivities.name);

  constructor(private readonly access: LinkedAdminAccessService) {}

  /**
   * Remove the task's entitlements from the admin identity's account in the task's tenant. A 429
   * waits the target's retry-after, a client error (a refusal, a missing config, an account EuroID
   * cannot find without a positive answer) fails at once, anything else is retried per
   * CONNECTOR_RETRY.
   */
  async removeLinkedAdminAccess(
    task: MoverAdminAccessTask,
    tenantId: string,
    correlationId?: string,
  ): Promise<MoverAdminAccessResult> {
    validateActivityContext({ tenantId, correlationId });
    return withTenantContext(
      tenantId,
      async () => {
        try {
          const result = await this.access.remove(task, tenantId, correlationId);
          this.logger.log(
            `[Mover] ${task.connector}, admin identity ${task.adminIdentityId} of identity ` +
              `${task.identityId}: ` +
              (result.accountGone
                ? 'the target has no such account'
                : `${result.changed} removed, ${result.unchanged} already gone`),
          );
          return result;
        } catch (e: unknown) {
          throw asDeprovisionFailure(task.connector, e);
        }
      },
      { correlationId },
    );
  }
}

/**
 * removeLinkedAdminAccess for each connector queue it runs on, keyed by queue name. worker.ts
 * adds these to the queue's plugin activities, so the queue the workflow calls is the queue that
 * registers the activity.
 */
export function moverLinkedAdminAccessQueueActivities(
  activities: MoverLinkedAdminAccessActivities,
): Record<string, Record<string, MoverLinkedAdminAccessActivities['removeLinkedAdminAccess']>> {
  const onQueue = {
    removeLinkedAdminAccess: activities.removeLinkedAdminAccess.bind(activities),
  };
  return Object.fromEntries(MOVER_CONNECTORS.map((c) => [QUEUE_NAMES[c], onQueue]));
}
