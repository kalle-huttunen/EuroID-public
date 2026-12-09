import {
  Inject,
  Injectable,
  NotFoundException,
  ConflictException,
  ForbiddenException,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import type {
  IdentityDocument,
  LinkedAdminAccount,
  IdentityProfile,
} from '../identity/schemas/identity.schema';
import { Identity } from '../identity/schemas/identity.schema';
import { maskEmail } from '../identity/identity-pii';
import { NOT_DELETED } from '../identity/identity.constants';
import {
  linkedAdminParentId,
  ownsLinkedAdmin,
  readLiveLinkedAdmins,
  UNTIERED_ADMIN_TIER,
  type ForeignLinkedAdmin,
  type LiveLinkedAdmin,
} from '../identity/linked-admin-identities';

/** Lean representation of an Identity document (from .lean()). */
interface IdentityLean {
  _id: { toString(): string };
  tenantId: string;
  profile: IdentityProfile;
  linkedAdminAccounts?: LinkedAdminAccount[];
  parentIdentityId?: string;
  adminTier?: string;
  provisioning?: Array<{ targetSystem: string; status?: string; [key: string]: unknown }>;
  [key: string]: unknown;
}
import { IdentityService } from '../identity/identity.service';
import { EmploymentType, UserStatus } from '@shared/dtos/standard-user.dto';
import { DomainEventEmitterService } from '@infrastructure/events/event-emitter.service';
import { DomainEventType } from '@infrastructure/events/event-types';
import { getCurrentTenantId } from '@infrastructure/multi-tenancy/tenant-context.helper';
import { getRequestContext } from '@infrastructure/middleware/get-request-context';
import { LoggerFactoryService } from '@infrastructure/observability/contextual-logger.service';
import { type PamConfig, pamConfig } from '@infrastructure/config/pam.config';
import { adminUpn, withNumericSuffix } from './admin-upn';
import {
  PrivilegedSessionService,
  type AdminActivationResult,
  type AdminDeactivationResult,
} from './privileged-session.service';
import { PAM_SOURCE_SYSTEM } from '@shared/utils/linked-admin-profile';
import type { PamOktaStatusReader } from '@shared/types/pam-session';
import type { PamSweepOptions } from './pam-standing-sweep';
import { isIdentityBlockedFromPam } from './pam-eligibility';

const OPERATOR_ROLES = new Set(['operator', 'connector-admin', 'policy-admin', 'super-admin']);

function isDuplicateKeyError(err: unknown): boolean {
  return Boolean(err && typeof err === 'object' && (err as { code?: unknown }).code === 11000);
}

@Injectable()
export class PrivilegedAccessService {
  private readonly logger = this.loggerFactory.create(PrivilegedAccessService.name);
  private readonly pamMaxSessionHours: Record<string, number>;

  constructor(
    @InjectModel(Identity.name) private readonly identityModel: Model<IdentityDocument>,
    private readonly identityService: IdentityService,
    private readonly eventEmitter: DomainEventEmitterService,
    private readonly loggerFactory: LoggerFactoryService,
    @Inject(pamConfig.KEY) private readonly pamConf: PamConfig,
    private readonly sessions: PrivilegedSessionService,
  ) {
    this.pamMaxSessionHours = {
      TIER_0: this.pamConf.tier0MaxHours,
      TIER_1: this.pamConf.tier1MaxHours,
      TIER_2: this.pamConf.tier2MaxHours,
    };
  }

  /**
   * The admin UPN for the person's tier (adminUpn: ADMIN_UPN_PATTERN, names in ASCII), free among
   * live identities. Another person's identity holding it gives the next numeric suffix
   * (adm-ada.lovelace2@...), up to ADMIN_UPN_MAX_SUFFIX. The person's own admin account of
   * another tier holding it is a 409: the pattern has no `{tier}`, so the person cannot have a
   * second admin account. Messages name no address: the activity's failure reaches workflow
   * history in clear.
   */
  private async freeAdminUpn(
    parentIdentityId: string,
    adminTier: string,
    profile: { firstName?: string; lastName?: string; email: string },
    tenantId: string,
  ): Promise<string> {
    const base = adminUpn(this.pamConf.adminUpnPattern, { ...profile, adminTier });
    const maxSuffix = this.pamConf.adminUpnMaxSuffix;
    for (let n = 1; n <= maxSuffix; n++) {
      const candidate = n === 1 ? base : withNumericSuffix(base, n);
      // Live identities only, as the unique email index: a former employee's address is free
      const holder = await this.identityModel
        .findOne({ tenantId, 'profile.email': candidate, ...NOT_DELETED })
        .exec();
      if (!holder) return candidate;
      const otherTier = holder.parentIdentityId
        ? String(holder.parentIdentityId) === parentIdentityId
        : false;
      if (otherTier) {
        throw new ConflictException(
          `The ${adminTier} admin account cannot be created: ADMIN_UPN_PATTERN gives it the UPN ` +
            `of this person's ${holder.adminTier ?? 'other'} admin account. Add {tier} to ` +
            'ADMIN_UPN_PATTERN (for example adm-{firstName}.{lastName}-{tier}@{domain}) to give ' +
            'a person one admin account per tier.',
        );
      }
    }
    throw new ConflictException(
      `The ${adminTier} admin account cannot be created: live identities hold the UPN ` +
        `ADMIN_UPN_PATTERN gives it and its numeric suffixes up to ${maxSuffix} ` +
        '(ADMIN_UPN_MAX_SUFFIX).',
    );
  }

  /**
   * Create a linked admin identity for a parent identity. Idempotent: returns existing if one exists for this tier.
   */
  async createLinkedAdminIdentity(
    parentIdentityId: string,
    adminTier: string,
    tenantId?: string,
    actor?: string,
  ): Promise<IdentityDocument> {
    const tid = tenantId ?? getRequestContext()?.tenantId ?? getCurrentTenantId();
    // A deleted (offboarded) parent gets no new privileged account
    const parent = await this.identityModel
      .findOne({ _id: parentIdentityId, tenantId: tid, ...NOT_DELETED })
      .exec();
    if (!parent?.profile?.email) {
      throw new NotFoundException(`Parent identity ${parentIdentityId} not found`);
    }

    const profile = parent.profile as { firstName?: string; lastName?: string; email?: string };
    const firstName = profile.firstName ?? 'Admin';
    const lastName = profile.lastName ?? 'User';
    const parentEmail = profile.email ?? '';

    // The tier's admin identity, if one is live: a deleted one (offboarded) holds no account, so
    // a new one is created. Its entry stays, so every entry of the tier is looked at. One whose
    // parentIdentityId names someone else is not the person's (ownsLinkedAdmin), whatever the
    // entry says: onboarding would grant the tier's entitlements to another person's account.
    const existing = parent.linkedAdminAccounts as LinkedAdminAccount[] | undefined;
    const tierIds = (existing ?? [])
      .filter((la) => la.adminTier === adminTier)
      .map((la) => la.identityId);
    if (tierIds.length > 0) {
      const candidates = await this.identityModel
        .find({ _id: { $in: tierIds }, tenantId: tid, ...NOT_DELETED })
        .sort({ _id: 1 })
        .exec();
      const adminIdentity = candidates.find((doc) =>
        ownsLinkedAdmin(doc, parentIdentityId, existing),
      );
      if (adminIdentity) {
        this.logger.log(`Linked admin for tier ${adminTier} already exists: ${adminIdentity._id}`);
        return adminIdentity;
      }
    }

    const adminEmail = await this.freeAdminUpn(
      parentIdentityId,
      adminTier,
      { firstName, lastName, email: parentEmail },
      tid,
    );

    let adminIdentity: IdentityDocument;
    try {
      adminIdentity = await this.identityModel.create({
        tenantId: tid,
        profile: {
          firstName,
          lastName,
          email: adminEmail,
          userPrincipalName: adminEmail,
          employmentType: EmploymentType.ADMIN_ACCOUNT,
          status: UserStatus.PENDING,
          // With ADMIN_ACCOUNT: the connectors create its accounts disabled (linked-admin-profile.ts)
          sourceSystem: PAM_SOURCE_SYSTEM,
          sourceUserId: `${parentIdentityId}-${adminTier}`,
        },
        sources: [],
        controls: {},
        provisioning: [],
        parentIdentityId,
        adminTier,
      });
    } catch (err: unknown) {
      if (!isDuplicateKeyError(err)) throw err;
      const raceParent = await this.identityModel
        .findOne({ _id: parentIdentityId, tenantId: tid, ...NOT_DELETED })
        .exec();
      const raceLinks = raceParent?.linkedAdminAccounts as LinkedAdminAccount[] | undefined;
      const raceTierIds = (raceLinks ?? [])
        .filter((la) => la.adminTier === adminTier)
        .map((la) => la.identityId);
      if (raceTierIds.length > 0) {
        const candidates = await this.identityModel
          .find({ _id: { $in: raceTierIds }, tenantId: tid, ...NOT_DELETED })
          .sort({ _id: 1 })
          .exec();
        const existingRace = candidates.find((doc) =>
          ownsLinkedAdmin(doc, parentIdentityId, raceLinks),
        );
        if (existingRace) return existingRace;
      }
      throw new ConflictException(
        `Admin identity for parent ${parentIdentityId} and tier ${adminTier} could not be created due to a concurrent write`,
      );
    }

    const linkedEntry: LinkedAdminAccount = {
      identityId: adminIdentity._id.toString(),
      adminTier,
      status: 'PENDING',
    };

    await this.identityModel.findOneAndUpdate(
      { _id: parentIdentityId, tenantId: tid },
      { $push: { linkedAdminAccounts: linkedEntry } },
    );

    // The admin identity is the aggregate; no admin UPN (audit log, websocket, webhooks)
    this.eventEmitter.emit(
      DomainEventType.ADMIN_ACCOUNT_CREATED,
      adminIdentity._id.toString(),
      { parentIdentityId, adminTier },
      { actor: actor ?? 'privileged-access-service' },
    );

    this.logger.log(
      `Created linked admin identity ${maskEmail(adminEmail)} for parent ${parentIdentityId}`,
    );
    return adminIdentity;
  }

  /**
   * Start a privileged session (privilegedSessionWorkflow): it enables the admin identity's
   * accounts in the target systems for the tier's PAM_TIER*_MAX_HOURS. Answers ACTIVE (with
   * `expiresAt`) once they are enabled, ACTIVATING while the wait (PAM_ACTIVATION_WAIT_MS) is not
   * enough, 502 with the reason when enabling failed (nothing stays enabled), 409 while a session
   * of it runs (PrivilegedSessionService.activate).
   */
  async activateAdminAccount(
    adminIdentityId: string,
    requesterIdentityId?: string,
    requesterRoles?: string[],
    actor?: string,
  ): Promise<AdminActivationResult> {
    const tenantId = getRequestContext()?.tenantId || getCurrentTenantId();
    // Activation grants privileged access: a deleted (offboarded) admin identity is not found
    const admin = await this.identityModel
      .findOne({ _id: adminIdentityId, tenantId, ...NOT_DELETED })
      .exec();
    // Its person: the parent link, else the one entry that names it (linkedAdminParentId)
    const parentId = admin
      ? await linkedAdminParentId(this.identityModel, admin, tenantId)
      : undefined;
    if (!admin || !parentId) {
      throw new NotFoundException(
        `Admin identity ${adminIdentityId} not found or not a linked admin`,
      );
    }

    const isInternalCall = requesterIdentityId === undefined && requesterRoles === undefined;
    const isParent = requesterIdentityId && parentId === requesterIdentityId;
    const hasAdminOverride =
      requesterRoles?.includes('super-admin') || requesterRoles?.includes('connector-admin');
    if (!isInternalCall && !isParent && !hasAdminOverride) {
      throw new ForbiddenException(
        'Only the parent identity can activate their admin account, or a connector-admin/super-admin',
      );
    }

    if (isIdentityBlockedFromPam(admin)) {
      throw new ConflictException(
        `Admin account ${adminIdentityId} cannot be activated while login-disabled, suspended, or terminated.`,
      );
    }

    // The person the account belongs to must still exist and be active (not deleted, disabled, or suspended)
    const liveParent = await this.identityModel
      .findOne({ _id: parentId, tenantId, ...NOT_DELETED })
      .select('_id linkedAdminAccounts deletedAt controls.isLoginDisabled profile.status')
      .lean()
      .exec();
    if (!liveParent) {
      throw new ConflictException(
        `Admin account ${adminIdentityId} cannot be activated: its parent identity ${parentId} ` +
          'is deleted. Deactivate it instead.',
      );
    }
    if (isIdentityBlockedFromPam(liveParent)) {
      throw new ConflictException(
        `Admin account ${adminIdentityId} cannot be activated: its parent identity ${parentId} ` +
          'is inactive or login-disabled. Deactivate it instead.',
      );
    }

    // The session enables the accounts, then records ACTIVE (privilegedSessionWorkflow)
    // The admin identity's tier, else the one its owner's entry names
    const entryTier = (liveParent.linkedAdminAccounts ?? []).find(
      (la) => la.identityId === adminIdentityId,
    )?.adminTier;
    const tier = admin.adminTier ?? entryTier ?? 'TIER_2';
    const maxHours = this.pamMaxSessionHours[tier] ?? this.pamMaxSessionHours.TIER_2;
    const durationMs = maxHours * 60 * 60 * 1000;
    return actor
      ? this.sessions.activate(adminIdentityId, parentId, durationMs, tenantId, actor)
      : this.sessions.activate(adminIdentityId, parentId, durationMs, tenantId);
  }

  /**
   * End the privileged session: a running session is signalled; with none running a
   * disable-only run starts, so the accounts end disabled in the target systems either way.
   * Works on any admin identity (a deleted one, one of a deleted parent): taking access away
   * stays open. Answers INACTIVE (or PENDING) once the entry left ACTIVE and ACTIVATING,
   * DEACTIVATING while the wait is not enough. The provisioning entries stay (offboarding reads
   * them).
   */
  async deactivateAdminAccount(
    adminIdentityId: string,
    requesterIdentityId?: string,
    requesterRoles?: string[],
    actor?: string,
  ): Promise<AdminDeactivationResult> {
    const tenantId = getRequestContext()?.tenantId || getCurrentTenantId();
    const admin = await this.identityModel.findOne({ _id: adminIdentityId, tenantId }).exec();
    const parentId = admin
      ? await linkedAdminParentId(this.identityModel, admin, tenantId)
      : undefined;
    if (!admin || !parentId) {
      throw new NotFoundException(
        `Admin identity ${adminIdentityId} not found or not a linked admin`,
      );
    }

    const isInternalCall = requesterIdentityId === undefined && requesterRoles === undefined;
    const isParent = requesterIdentityId && parentId === requesterIdentityId;
    const hasAdminOverride =
      requesterRoles?.includes('super-admin') || requesterRoles?.includes('connector-admin');
    if (!isInternalCall && !isParent && !hasAdminOverride) {
      throw new ForbiddenException(
        'Only the parent identity can deactivate their admin account, or a connector-admin/super-admin',
      );
    }

    return actor
      ? this.sessions.deactivate(adminIdentityId, parentId, tenantId, 'deactivated', actor)
      : this.sessions.deactivate(adminIdentityId, parentId, tenantId, 'deactivated');
  }

  /**
   * The person's linked admin account entries whose admin identity is live. An entry that names
   * another person's admin identity (its own parentIdentityId; ownsLinkedAdmin) is a broken link:
   * it stays in the answer, marked `linkedToAnotherPerson: true`, never as the person's own
   * (offboarding leaves that identity alone and audits LINKED_ADMIN_LINK_MISMATCH).
   */
  async getLinkedAdminAccounts(
    parentIdentityId: string,
    requesterIdentityId?: string,
    requesterRoles?: string[],
  ): Promise<Array<LinkedAdminAccount & { linkedToAnotherPerson?: true }>> {
    const tenantId = getRequestContext()?.tenantId || getCurrentTenantId();
    const parent = await this.identityModel
      .findOne({ _id: parentIdentityId, tenantId, ...NOT_DELETED })
      .exec();
    if (!parent) throw new NotFoundException(`Parent identity ${parentIdentityId} not found`);

    const isOwn = requesterIdentityId && parentIdentityId === requesterIdentityId;
    const hasOperatorRole =
      requesterRoles?.includes('operator') ||
      requesterRoles?.includes('connector-admin') ||
      requesterRoles?.includes('policy-admin') ||
      requesterRoles?.includes('super-admin');
    if (!isOwn && !hasOperatorRole) {
      throw new ForbiddenException(
        'You can only view linked admin accounts for your own identity, or as an operator',
      );
    }
    // A deleted admin identity's entry stays on the parent (createLinkedAdminIdentity): leave it out
    const entries = parent.linkedAdminAccounts ?? [];
    if (entries.length === 0) return [];
    const live = (await this.identityModel
      .find({ _id: { $in: entries.map((la) => la.identityId) }, tenantId, ...NOT_DELETED })
      .select('_id parentIdentityId')
      .lean()
      .exec()) as unknown as Array<{ _id: unknown; parentIdentityId?: string | null }>;
    const liveById = new Map(live.map((doc) => [String(doc._id), doc]));
    return entries
      .filter((la) => liveById.has(la.identityId))
      .map((la) => {
        const admin = liveById.get(la.identityId)!;
        if (ownsLinkedAdmin(admin, parentIdentityId, entries)) return la;
        const entry = (la as { toObject?: () => LinkedAdminAccount }).toObject?.() ?? la;
        return { ...entry, linkedToAnotherPerson: true as const };
      });
  }

  /**
   * The parent's live linked admin identities, which offboarding the parent offboards first
   * (linked-admin-identities.ts: the identities whose `parentIdentityId` is the parent, and those
   * without one that its `linkedAdminAccounts` entries name), not deleted, in this tenant, oldest
   * first, each with its email (its UPN); and the entries that name another person's admin
   * identity (`foreign`), which the offboarding leaves alone and puts on record.
   */
  async readLiveLinkedAdmins(
    parentIdentityId: string,
    tenantId: string,
  ): Promise<{ admins: LiveLinkedAdmin[]; foreign: ForeignLinkedAdmin[] }> {
    const { admins, foreign } = await readLiveLinkedAdmins(
      this.identityModel,
      parentIdentityId,
      tenantId,
    );
    return {
      admins: admins.map((admin) => ({
        identityId: String(admin._id),
        email: admin.profile?.email ?? '',
      })),
      foreign,
    };
  }

  /**
   * The hourly expiry sweep's safety net for sessions: each ACTIVE entry whose `expiresAt` has
   * passed gets its session ended, as a deactivation (the session's own timer normally ends it
   * first). Returns how many.
   */
  async deactivateExpiredSessions(tenantId: string): Promise<number> {
    return this.sessions.endExpired(tenantId, new Date());
  }

  /**
   * The hourly sweep: disable-only runs for live admin identities whose accounts may still be
   * enabled outside a session (PrivilegedSessionService.convergeStandingState). `readOktaStatus`
   * lets it leave alone an Okta account still waiting for its owner's activation.
   */
  async convergeStandingState(
    tenantId: string,
    readerOrOpts?: PamOktaStatusReader | PamSweepOptions,
  ): Promise<number> {
    return this.sessions.convergeStandingState(tenantId, readerOrOpts);
  }

  /** After admin account provisioning (PrivilegedSessionService.settleAfterProvisioning). */
  async settleAfterProvisioning(adminIdentityId: string, tenantId: string): Promise<boolean> {
    return this.sessions.settleAfterProvisioning(adminIdentityId, tenantId);
  }

  /**
   * List all admin accounts across identities (for dashboard).
   */
  async listAllAdminAccounts(
    tenantId?: string,
    requesterIdentityId?: string,
    requesterRoles?: string[],
  ): Promise<
    Array<{
      adminIdentityId: string;
      adminEmail: string;
      parentIdentityId: string;
      parentEmail: string;
      adminTier: string;
      /** The session: PENDING, ACTIVATING, ACTIVE (until `expiresAt`) or INACTIVE. */
      status: string;
      activatedAt?: Date;
      expiresAt?: Date;
      /** Why the last activation failed (nothing stayed enabled). */
      activationError?: string;
      /** Why disabling the accounts failed (they may still be enabled; retried hourly). */
      disableError?: string;
      /** The parent identity is deleted or gone: the account cannot be activated, only deactivated. */
      parentDeleted: boolean;
    }>
  > {
    const tid = tenantId ?? getCurrentTenantId();
    const hasOperatorRole =
      requesterRoles === undefined || requesterRoles.some((r) => OPERATOR_ROLES.has(r));
    if (!hasOperatorRole && !requesterIdentityId) {
      return [];
    }
    // Deleted (offboarded) admin identities are left out; a live one of a deleted parent stays
    // listed, marked, so its session can still be ended
    // With a parent link, and an ADMIN_ACCOUNT without one that exactly one person's entry names
    // (its owner, as linkedAdminParentId and onboarding take it)
    const found = (await this.identityModel
      .find({
        tenantId: tid,
        ...NOT_DELETED,
        $or: [
          { parentIdentityId: { $exists: true, $ne: null } },
          { 'profile.employmentType': EmploymentType.ADMIN_ACCOUNT },
        ],
      })
      .select('_id profile.email parentIdentityId adminTier')
      .lean()
      .exec()) as unknown as IdentityLean[];
    const unlinked = found.filter((a) => !a.parentIdentityId).map((a) => a._id.toString());

    const parentIds = [
      ...new Set(found.map((a) => a.parentIdentityId).filter((id): id is string => !!id)),
    ];
    const parents = await this.identityModel
      .find({
        tenantId: tid,
        $or: [
          { _id: { $in: parentIds } },
          ...(unlinked.length ? [{ 'linkedAdminAccounts.identityId': { $in: unlinked } }] : []),
        ],
      })
      .select('_id profile.email linkedAdminAccounts deletedAt')
      .lean()
      .exec();
    const owners = new Map<string, string[]>();
    for (const p of parents as unknown as IdentityLean[]) {
      for (const la of p.linkedAdminAccounts ?? []) {
        if (!unlinked.includes(la.identityId) || la.identityId === p._id.toString()) continue;
        owners.set(la.identityId, [...(owners.get(la.identityId) ?? []), p._id.toString()]);
      }
    }
    const admins = found
      .map((a) => {
        const named = owners.get(a._id.toString()) ?? [];
        const parentIdentityId = a.parentIdentityId ?? (named.length === 1 ? named[0] : undefined);
        return { ...a, parentIdentityId };
      })
      .filter(
        (a) =>
          !!a.parentIdentityId && (hasOperatorRole || a.parentIdentityId === requesterIdentityId),
      );

    const parentMap = new Map(parents.map((p) => [p._id.toString(), p as unknown as IdentityLean]));

    return admins.map((a) => {
      const parent = parentMap.get(a.parentIdentityId!);
      const linked = (parent?.linkedAdminAccounts ?? []).find(
        (la) => la.identityId === a._id.toString(),
      );
      return {
        adminIdentityId: a._id.toString(),
        adminEmail: a.profile?.email ?? '',
        parentIdentityId: a.parentIdentityId!,
        parentEmail: parent?.profile?.email ?? '',
        adminTier: a.adminTier || linked?.adminTier || UNTIERED_ADMIN_TIER,
        status: linked?.status ?? 'PENDING',
        activatedAt: linked?.activatedAt,
        expiresAt: linked?.expiresAt,
        activationError: linked?.activationError,
        disableError: linked?.disableError,
        parentDeleted: !parent || !!parent.deletedAt,
      };
    });
  }
}
