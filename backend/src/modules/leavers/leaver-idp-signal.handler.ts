import { Injectable, Logger } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { DomainEventType } from '@infrastructure/events/event-types';
import type { DomainEvent } from '@infrastructure/events/domain-event.interface';
import type { IdentityIdpDeactivatedPayload } from '@infrastructure/events/event-payloads';
import { withTenantContext } from '@infrastructure/multi-tenancy/tenant-context.helper';
import { LeaverIdpSignalService, type IdpSignalOutcome } from './leaver-idp-signal.service';

/**
 * Raises an identity provider's deactivation (identity.idp_deactivated, emitted by the SCIM
 * Users controller) as a leaver event that waits for approval. The tenant is the one the event
 * was emitted in. Asynchronous, so a failure reaches the dead-letter queue, where the handler can
 * be run again; LeaverIdpSweepService raises what it missed as well.
 */
@Injectable()
export class LeaverIdpSignalHandler {
  private readonly logger = new Logger(LeaverIdpSignalHandler.name);

  constructor(private readonly signal: LeaverIdpSignalService) {}

  @OnEvent(DomainEventType.IDENTITY_IDP_DEACTIVATED, { async: true })
  async handleIdpDeactivated(
    event: DomainEvent<IdentityIdpDeactivatedPayload>,
  ): Promise<IdpSignalOutcome | undefined> {
    const tenantId = event.metadata?.tenantId;
    if (!tenantId) {
      this.logger.warn(`[Leavers] ${event.type} without a tenant, skipping the IdP leaver signal`);
      return undefined;
    }
    return withTenantContext(
      tenantId,
      () => this.signal.raise(tenantId, event.payload.identityId),
      { actor: event.metadata.actor, correlationId: event.metadata.correlationId },
    );
  }
}
