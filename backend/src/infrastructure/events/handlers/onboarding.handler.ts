import { ForbiddenException, Injectable, Logger } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { InjectModel } from '@nestjs/mongoose';
import type { Model } from 'mongoose';
import { DomainEventType } from '../event-types';
import { DomainEvent } from '../domain-event.interface';
import {
  IdentityCreatedPayload,
  IdentityCorrelatedPayload,
  IdentityUpdatedPayload,
  IdentityProvisionRequestedPayload,
  type OnboardingRefusedAnswer,
} from '../event-payloads';
import { IdentityService } from '../../../modules/identity/identity.service';
import { OnboardingService } from '../../../modules/onboarding/onboarding.service';
import type { OnboardingStartedBy } from '../../../modules/onboarding/onboarding.service';
import { withTenantContext } from '../../multi-tenancy/tenant-context.helper';
import { isProvisionedForMover, movedTriggerFields } from './mover.handler';
import { maskEmails } from '../../../activities/deprovision-failure';
import {
  JoinerEvent,
  type JoinerEventDocument,
} from '../../../modules/joiners/schemas/joiner-event.schema';
import { hasOpenJoiner } from '../../../modules/joiners/open-joiner';

const CRITICAL_FIELDS = ['departmentName', 'jobTitle', 'location', 'managerEmail'];

/**
 * Who stands behind the run an event starts: the person whose request caused it (its roles in the
 * payload, the event's actor), checked before the start; else the system, `system` saying why
 * no person does. An event stored before it carried roles is handled as it was then.
 */
function startedByOf(
  event: DomainEvent<unknown>,
  roles: string[] | undefined,
  system: string,
): OnboardingStartedBy {
  return roles
    ? { person: { actor: event.metadata.actor, roles }, checkAtStart: true }
    : { system };
}

/**
 * Fire-and-forget: When identity is updated with critical fields or correlated via manual link,
 * enqueue onboarding workflow. No policy evaluation here — provisioning logic lives in the workflow.
 * Keeps event handlers as notification/audit layers only to prevent circularity.
 * An edit starts none for an open HR joiner (hasOpenJoiner): the joiner flow starts its onboarding
 * when its rules allow (start date, HR leaver, mass-joiner limit). The workflow provisions only
 * while the pipeline is DEPLOYED, whatever started it.
 */
@Injectable()
export class OnboardingEventHandler {
  private readonly logger = new Logger(OnboardingEventHandler.name);

  constructor(
    private readonly identityService: IdentityService,
    private readonly onboardingService: OnboardingService,
    // Read only: an open HR joiner's onboarding is the joiner flow's (hasOpenJoiner)
    @InjectModel(JoinerEvent.name) private readonly joinerEventModel: Model<JoinerEventDocument>,
  ) {}

  @OnEvent(DomainEventType.IDENTITY_CREATED, { async: true })
  async handleIdentityCreated(event: DomainEvent<IdentityCreatedPayload>): Promise<void> {
    const depth = event.metadata?.depth ?? 0;
    if (depth > 0) return;
    const { identityId } = event.payload;
    if (!event.payload.triggerWorkflow) return;

    const tenantId = event.metadata?.tenantId;
    if (!tenantId) {
      this.logger.warn(
        `[Onboarding] IDENTITY_CREATED for ${event.aggregateId} missing tenantId, skipping`,
      );
      return;
    }

    try {
      await withTenantContext(tenantId, async () => {
        // The event carries no email: the workflow reads the identity by the one stored now
        const identity = await this.identityService.findIdentityById(identityId);
        const email = identity?.profile?.email;
        if (!email) {
          this.logger.warn(`[Onboarding] Identity ${identityId} has no email, skipping`);
          return;
        }
        this.logger.log(
          `[Onboarding] Identity ${identityId} created with triggerWorkflow, enqueueing onboarding`,
        );
        // No emitter sets triggerWorkflow today (POST /identity starts its run through
        // identity.provision_requested); an event stored with it is no person's request now
        await this.onboardingService.triggerOnboarding(
          { identityId, email },
          { system: 'identity.created with triggerWorkflow' },
        );
      });
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error);
      this.logger.error(
        `[Onboarding] Failed to enqueue onboarding for ${identityId}: ${maskEmails(msg)}`,
      );
    }
  }

  @OnEvent(DomainEventType.IDENTITY_UPDATED, { async: true })
  async handleIdentityUpdated(event: DomainEvent<IdentityUpdatedPayload>): Promise<void> {
    const depth = event.metadata?.depth ?? 0;
    if (depth > 0) {
      this.logger.debug(
        `[Onboarding] Skipping IDENTITY_UPDATED depth=${depth} (prevent circular provisioning)`,
      );
      return;
    }

    // PATCH /identity/:id?syncToEntra=true starts its run itself (the mover, else onboarding
    // through identity.provision_requested) and reports the outcome. Starting one here as well
    // collided with it on the workflow id, so the API could report a failed sync for a run that
    // started.
    if (event.payload.syncToEntra) {
      this.logger.debug(
        `[Onboarding] Skipping IDENTITY_UPDATED with syncToEntra (started by PATCH)`,
      );
      return;
    }

    const criticalFieldsChanged = event.payload.changedFields?.some((f) =>
      CRITICAL_FIELDS.includes(f),
    );
    if (!criticalFieldsChanged) return;

    // Mover guard: an edit that changed a trigger attribute's value (the event carries its
    // before-value) of an identity provisioned to a target system is the mover handler's.
    // Onboarding re-runs only for an identity that is not provisioned yet.
    const moved = movedTriggerFields(event.payload).length > 0;

    const identityId = event.payload.identityId;
    const tenantId = event.metadata?.tenantId;
    if (!tenantId) {
      this.logger.warn(
        `[Onboarding] IDENTITY_UPDATED for ${identityId} missing tenantId, skipping`,
      );
      return;
    }

    try {
      await withTenantContext(tenantId, async () => {
        // The event carries no email: the workflow reads the identity by the one stored now
        const identity = await this.identityService.findIdentityById(identityId);
        if (moved && isProvisionedForMover(identity)) {
          this.logger.debug(`[Onboarding] Skipping ${identityId}: deferring to the mover handler`);
          return;
        }
        const email = identity?.profile?.email;
        if (!email) {
          this.logger.warn(`[Onboarding] Identity ${identityId} has no email, skipping`);
          return;
        }
        if (await hasOpenJoiner(this.joinerEventModel, tenantId, identityId)) {
          this.logger.log(
            `[Onboarding] Identity ${identityId} is an open HR joiner: the joiner flow starts it`,
          );
          return;
        }
        this.logger.log(
          `[Onboarding] Identity ${identityId}: critical fields changed, enqueueing onboarding`,
        );
        // A person's edit (PATCH, controls) carries their roles: the run starts only when they
        // may create every admin tier it would (a refusal is audited by the check)
        await this.onboardingService.triggerOnboarding(
          { identityId, email },
          startedByOf(
            event,
            event.payload.requesterRoles,
            'an edit no person requested (SCIM, or an event stored before requesterRoles)',
          ),
        );
      });
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error);
      this.logger.error(
        `[Onboarding] Failed to enqueue onboarding for ${identityId}: ${maskEmails(msg)}`,
      );
    }
  }

  // No `async: true`: called through emitAndWait, and EventEmitter2 would then return a
  // setImmediate handle instead of this result. suppressErrors: false lets a failed start reach
  // the controller, which reports an onboarding run already in progress as such.
  @OnEvent(DomainEventType.IDENTITY_PROVISION_REQUESTED, { suppressErrors: false })
  async handleProvisionRequested(
    event: DomainEvent<IdentityProvisionRequestedPayload>,
  ): Promise<string | undefined> {
    const { syncToEntra, reason, requesterRoles, approver } = event.payload;
    // Every emitter names the identity as the aggregate (controller, joiners, identity-sync-run)
    const identityId = event.aggregateId;
    const tenantId = event.metadata?.tenantId;

    try {
      const workflowId = await withTenantContext(tenantId ?? '', async () => {
        // The event carries no email: the workflow reads the identity by the one stored now
        const identity = await this.identityService.findIdentityById(identityId);
        const email = identity?.profile?.email;
        if (!email) {
          this.logger.warn(`[Onboarding] Identity ${identityId} has no email, nothing started`);
          return undefined;
        }
        // A person's request carries their roles: 403 (thrown to the caller) when the run would
        // create or grant to an admin account of a tier they may not create
        const options = {
          ...(syncToEntra ? { syncToEntra: true } : {}),
          ...(reason ? { reason } : {}),
        };
        // A person's request is checked before the start; an approved joiner batch's member is
        // the approver's run, which leaves out a tier they may not create (no refusal here)
        return this.onboardingService.triggerOnboarding(
          { identityId, email },
          approver && !requesterRoles
            ? { person: approver, checkAtStart: false }
            : startedByOf(event, requesterRoles, reason ?? 'a provision request no person made'),
          Object.keys(options).length > 0 ? options : undefined,
        );
      });
      return workflowId;
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error);
      this.logger.error(`[Onboarding] Failed to trigger for ${identityId}: ${maskEmails(msg)}`);
      throw error;
    }
  }

  /**
   * A manual link (POST /identity/:id/link) starts the linked person's onboarding. The link carries
   * the operator's roles: the run starts only when they may create every admin tier it would, and
   * a refusal (audited by the check) is the answer the link route reports. No `async: true`: the
   * link awaits this answer (emitAndWait), which EventEmitter2 would otherwise replace with a
   * setImmediate handle. A link stored before it carried roles starts as it did.
   */
  @OnEvent(DomainEventType.IDENTITY_CORRELATED)
  async handleIdentityCorrelated(
    event: DomainEvent<IdentityCorrelatedPayload>,
  ): Promise<string | OnboardingRefusedAnswer | undefined> {
    const depth = event.metadata?.depth ?? 0;
    if (depth > 0) {
      this.logger.debug(
        `[Onboarding] Skipping IDENTITY_CORRELATED depth=${depth} (prevent circular provisioning)`,
      );
      return undefined;
    }

    if (event.payload.correlationRule !== 'manual-link') return undefined;

    const identityId = event.aggregateId;
    const tenantId = event.metadata?.tenantId;
    if (!tenantId) {
      this.logger.warn(
        `[Onboarding] IDENTITY_CORRELATED for ${identityId} missing tenantId, skipping`,
      );
      return undefined;
    }

    try {
      return await withTenantContext(tenantId, async () => {
        const identity = await this.identityService.findIdentityById(identityId);
        const email = identity?.profile?.email;
        if (!email) {
          this.logger.warn(`[Onboarding] Identity ${identityId} has no email, skipping`);
          return undefined;
        }
        this.logger.log(
          `[Onboarding] Identity ${identityId}: manual link completed, enqueueing onboarding`,
        );
        return await this.onboardingService.triggerOnboarding(
          { identityId, email },
          startedByOf(
            event,
            event.payload.requesterRoles,
            'a manual link stored before the link carried roles',
          ),
        );
      });
    } catch (error: unknown) {
      if (error instanceof ForbiddenException) {
        this.logger.log(`[Onboarding] Onboarding of ${identityId} after its link refused`);
        return { onboardingRefused: true, message: error.message };
      }
      const msg = error instanceof Error ? error.message : String(error);
      this.logger.error(
        `[Onboarding] Failed to enqueue onboarding for ${identityId}: ${maskEmails(msg)}`,
      );
      return undefined;
    }
  }
}
