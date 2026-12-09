import { Injectable } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { InjectModel } from '@nestjs/mongoose';
import { isValidObjectId, Model } from 'mongoose';
import { DomainEvent } from '@infrastructure/events/domain-event.interface';
import { DomainEventType } from '@infrastructure/events/event-types';
import type {
  IdentityDeletedPayload,
  IdentityStatusChangedPayload,
  IdentityUpdatedPayload,
} from '@infrastructure/events/event-payloads';
import { LoggerFactoryService } from '@infrastructure/observability/contextual-logger.service';
import { UserStatus } from '@shared/dtos/standard-user.dto';
import { Identity, type IdentityDocument } from '../identity/schemas/identity.schema';
import { linkedAdminParentId } from '../identity/linked-admin-identities';
import { PamSessionService } from './pam-session.service';
import {
  BLOCKED_PAM_STATUSES,
  discoverOwnedLinkedAdmins,
  isIdentityBlockedFromPam,
} from './pam-eligibility';

/**
 * Ends PAM sessions and disables target admin accounts when an identity (admin or parent) is
 * deleted, login-disabled (kill switch), suspended, or terminated.
 */
@Injectable()
export class PamSessionEndHandler {
  private readonly logger = this.loggerFactory.create(PamSessionEndHandler.name);

  constructor(
    @InjectModel(Identity.name) private readonly identityModel: Model<IdentityDocument>,
    private readonly sessions: PamSessionService,
    private readonly loggerFactory: LoggerFactoryService,
  ) {}

  @OnEvent(DomainEventType.IDENTITY_DELETED, { async: true })
  async onIdentityDeleted(event: DomainEvent<IdentityDeletedPayload>): Promise<void> {
    const identityId = event.payload.identityId;
    const tenantId = event.metadata.tenantId;
    if (!isValidObjectId(identityId) || !tenantId) return;
    try {
      const identity = await this.identityModel
        .findOne({ _id: identityId, tenantId })
        .select('_id parentIdentityId profile.employmentType')
        .lean()
        .exec();
      if (!identity || !(await linkedAdminParentId(this.identityModel, identity, tenantId))) {
        return;
      }
      if (await this.sessions.endIfRunning(identityId, tenantId, 'offboarded')) {
        this.logger.log(`Ended the privileged session of deleted admin identity ${identityId}`);
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.warn(`Could not end the session of deleted identity ${identityId}: ${msg}`);
    }
  }

  @OnEvent(DomainEventType.IDENTITY_STATUS_CHANGED, { async: true })
  async onIdentityStatusChanged(event: DomainEvent<IdentityStatusChangedPayload>): Promise<void> {
    const { identityId, newStatus, reason } = event.payload;
    const tenantId = event.metadata.tenantId;
    if (!isValidObjectId(identityId) || !tenantId) return;
    if (reason !== 'login-disabled' && !BLOCKED_PAM_STATUSES.has(newStatus)) return;
    await this.endForBlockedIdentity(identityId, tenantId, reason || newStatus.toLowerCase());
  }

  @OnEvent(DomainEventType.IDENTITY_UPDATED, { async: true })
  async onIdentityUpdated(event: DomainEvent<IdentityUpdatedPayload>): Promise<void> {
    const { identityId, changedFields } = event.payload;
    const tenantId = event.metadata.tenantId;
    if (!isValidObjectId(identityId) || !tenantId) return;
    if (
      !changedFields?.includes('status') &&
      !changedFields?.includes('controls.isLoginDisabled')
    ) {
      return;
    }
    try {
      const identity = await this.identityModel
        .findOne({ _id: identityId, tenantId })
        .select('_id controls.isLoginDisabled profile.status deletedAt')
        .lean()
        .exec();
      if (!identity || !isIdentityBlockedFromPam(identity)) return;
      await this.endForBlockedIdentity(
        identityId,
        tenantId,
        identity.controls?.isLoginDisabled
          ? 'login-disabled'
          : (identity.profile?.status ?? 'suspended').toLowerCase(),
      );
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.warn(`Could not handle PAM end on identity.updated for ${identityId}: ${msg}`);
    }
  }

  private async endForBlockedIdentity(
    identityId: string,
    tenantId: string,
    reason: string,
  ): Promise<void> {
    try {
      const identity = await this.identityModel
        .findOne({ _id: identityId, tenantId })
        .select('_id parentIdentityId profile.employmentType linkedAdminAccounts')
        .lean()
        .exec();
      if (!identity) return;

      const targetAdminIds = new Set<string>();
      if (await linkedAdminParentId(this.identityModel, identity, tenantId)) {
        targetAdminIds.add(identityId);
      }
      const owned = await discoverOwnedLinkedAdmins(this.identityModel, identityId, tenantId, {
        includeDeleted: true,
        linkedAccountsHint: identity.linkedAdminAccounts,
      });
      for (const admin of owned) {
        targetAdminIds.add(String(admin._id));
      }

      for (const adminId of targetAdminIds) {
        try {
          await this.sessions.endSession(adminId, tenantId, reason);
        } catch (err: unknown) {
          const msg = err instanceof Error ? err.message : String(err);
          this.logger.warn(`Could not end PAM session for admin ${adminId}: ${msg}`);
        }
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.warn(`Could not end PAM sessions for blocked identity ${identityId}: ${msg}`);
    }
  }
}
