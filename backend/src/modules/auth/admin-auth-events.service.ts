import { Injectable } from '@nestjs/common';
import { DomainEventEmitterService } from '@infrastructure/events/event-emitter.service';
import { DomainEventType } from '@infrastructure/events/event-types';
import type { AdminUserDocument } from './schemas/admin-user.schema';

/**
 * The audit entries of console sign-ins and of every path that ends an admin's sessions, one
 * method per event. Ids only (admin-user-event-schemas.ts): no session id, no token, no address.
 * The aggregate is the admin's id and every entry names the admin's tenant, because the routes
 * of a sign-in, a refresh and a sign-out are public and carry no tenant context.
 */
@Injectable()
export class AdminAuthEventsService {
  constructor(private readonly events: DomainEventEmitterService) {}

  /** A completed sign-in got a session. The routes are public: the admin is the actor. */
  signedIn(admin: Pick<AdminUserDocument, '_id' | 'email' | 'tenantId' | 'authSource'>): void {
    const adminUserId = String(admin._id);
    const authSource = admin.authSource === 'saml' ? 'saml' : 'local';
    this.events.emit(
      DomainEventType.ADMIN_USER_SIGNED_IN,
      adminUserId,
      { adminUserId, authSource },
      { tenantId: admin.tenantId, actor: admin.email },
    );
  }

  /** A sign-out ended a session (or the single slot of an earlier build). */
  signedOut(adminUserId: string, tenantId: string, email: string): void {
    this.events.emit(
      DomainEventType.ADMIN_USER_SIGNED_OUT,
      adminUserId,
      { adminUserId },
      { tenantId, actor: email },
    );
  }

  /** A sign-in beyond AUTH_MAX_SESSIONS_PER_ADMIN ended the least recently used session. */
  sessionEvicted(adminUserId: string, tenantId: string): void {
    this.events.emit(
      DomainEventType.ADMIN_USER_SESSION_EVICTED,
      adminUserId,
      { adminUserId },
      { tenantId },
    );
  }

  /** A retired refresh token came back: its session ended. Whoever sent it is not known. */
  refreshTokenReused(adminUserId: string, tenantId: string): void {
    this.events.emit(
      DomainEventType.ADMIN_USER_REFRESH_TOKEN_REUSED,
      adminUserId,
      { adminUserId },
      { tenantId, actor: 'anonymous' },
    );
  }

  /** Every session of the admin ended (POST /auth/revoke/:userId, or a deactivation put back). */
  sessionsRevoked(adminUserId: string, tenantId: string, revokedBy: string): void {
    this.events.emit(
      DomainEventType.ADMIN_USER_SESSIONS_REVOKED,
      adminUserId,
      { adminUserId, revokedBy },
      { tenantId },
    );
  }

  /** The admin changed their password; every session ended. */
  passwordChanged(adminUserId: string, tenantId: string): void {
    this.events.emit(
      DomainEventType.ADMIN_USER_PASSWORD_CHANGED,
      adminUserId,
      { adminUserId },
      { tenantId },
    );
  }

  /** The admin was deactivated (every session ended) or reactivated. */
  activeChanged(adminUserId: string, tenantId: string, isActive: boolean, changedBy: string): void {
    this.events.emit(
      DomainEventType.ADMIN_USER_ACTIVE_CHANGED,
      adminUserId,
      { adminUserId, isActive, changedBy },
      { tenantId },
    );
  }
}
