/**
 * A linked admin identity is changed through a console route, and access is requested for it,
 * only by someone whose roles could create an admin account of its tier by hand (mayCreateAdminTier,
 * admin-tier-roles.ts, the rule of POST /privileged-access/:parentId/admin-accounts and of the
 * onboarding a person starts). Decided 2026-12-01 under the product owner's delegation.
 *
 * - Which identity: isLinkedAdminIdentity (a parentIdentityId, or the profile PrivilegedAccessService
 *   creates), or one an entry of some person's linkedAdminAccounts names (onboarding and offboarding
 *   take it as that person's admin account).
 * - Its tier: the identity's own adminTier, else what its owner's entry names (ownsLinkedAdmin: the
 *   parent's entry; without a parent, the entries that name it). A tier that cannot be told
 *   (none recorded, or entries that disagree) needs super-admin.
 * - A refusal is a 403 naming the tier and the role, after a warning audit entry (the requester as
 *   actor, the admin identity's id and tier, no name or address); the caller changes nothing.
 *
 * Callers: AdminTierChangeInterceptor (the identity write routes, ChecksAdminTier),
 * AccessRequestCreationService, POST /identity (hubWriteGuard: the identity its Hub upsert
 * would merge into or flag), and AccessReviewItemService.decide for an access review item of a
 * linked admin account (assertMayDecideReview: the tier stored on the item and the live one). System writers (the privileged access module, onboarding,
 * offboarding, the mover, HR and connector syncs) do not come through here.
 */
import { ConflictException, ForbiddenException, Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { isValidObjectId, type Model } from 'mongoose';
import { getCurrentTenantId } from '@infrastructure/multi-tenancy/tenant-context.helper';
import { AuditService } from '../audit/audit.service';
import {
  adminTierRefusal,
  adminTierRoles,
  mayCreateAdminTier,
} from '../privileged-access/admin-tier-roles';
import { isLinkedAdminIdentity, ownsLinkedAdmin } from './linked-admin-identities';
import type { HubBeforeConflictFlag, HubBeforeWrite } from './identity-hub-state';
import { emailCaseConflictFilter } from './identity-email-case-conflict';
import { escapeRegex } from '@shared/utils/escape-regex';
import { normalizeEmail } from '@shared/utils/email';
import { Identity, type IdentityDocument } from './schemas/identity.schema';
import { NOT_DELETED } from './identity.constants';

/** The person whose request it is: the audit actor and the roles the token carries. */
export interface AdminTierRequester {
  email?: string;
  sub?: string;
  roles?: readonly string[];
}

/** A change of the identity (its routes) or an access request for it. */
export type AdminTierChangeKind = 'change' | 'request';

/** What a refusal is audited as: a change, a request, or an access review decision. */
type RefusedKind = AdminTierChangeKind | 'review';

const ADMIN_GONE =
  'Not decided: the admin account this item reviews no longer exists or is no longer a linked ' +
  'admin account. The item stays undecided.';

const SUPER_ADMIN = 'super-admin';

interface AdminDoc {
  _id: unknown;
  parentIdentityId?: string | null;
  adminTier?: string;
  profile?: { employmentType?: string; sourceSystem?: string };
}

@Injectable()
export class AdminTierChangeCheckService {
  constructor(
    @InjectModel(Identity.name) private readonly identityModel: Model<IdentityDocument>,
    private readonly auditService: AuditService,
  ) {}

  /**
   * Resolves when the identity is no linked admin identity, or when the requester's roles allow
   * its tier; an id that is no ObjectId or names no identity is left to the caller (400, 404).
   * Otherwise audits the refusal and throws 403. `operation` names the route in the audit entry.
   */
  async assertMayChange(
    identityId: string | undefined,
    requester: AdminTierRequester | undefined,
    operation: string,
    kind: AdminTierChangeKind = 'change',
  ): Promise<void> {
    const refused = await this.refusalOf(identityId, requester);
    if (!refused) return;
    await this.auditRefusal(refused, requester, operation, kind);
    throw new ForbiddenException(refusalMessage(refused.tier, kind));
  }

  /**
   * A decision on an access review item of a linked admin account, in this order: the requester's
   * roles must allow the tier stored on the item (none stored: super-admin); the admin identity
   * must still be a live linked admin identity of the tenant (409 for every role otherwise: a
   * lookup that finds nothing waves nothing through); its live tier, resolved as refusalOf
   * resolves it, must be allowed too. A refusal is audited as a refused change and answered 403.
   */
  async assertMayDecideReview(
    adminIdentityId: string | undefined,
    storedTier: string | undefined,
    requester: AdminTierRequester | undefined,
    operation: string,
  ): Promise<void> {
    const roles = requester?.roles ?? [];
    const allows = (tier: string | undefined) =>
      tier ? mayCreateAdminTier(roles, tier) : roles.includes(SUPER_ADMIN);
    const refuse = async (tier: string | undefined) => {
      const refused = { identityId: adminIdentityId ?? 'unknown', ...(tier ? { tier } : {}) };
      await this.auditRefusal(refused, requester, operation, 'review');
      throw new ForbiddenException(reviewRefusal(tier));
    };
    if (!allows(storedTier)) await refuse(storedTier);

    const tenantId = getCurrentTenantId();
    const admin =
      adminIdentityId && isValidObjectId(adminIdentityId)
        ? ((await this.identityModel
            .findOne({ _id: adminIdentityId, tenantId, ...NOT_DELETED })
            .select('_id parentIdentityId adminTier profile.employmentType profile.sourceSystem')
            .lean()
            .exec()) as AdminDoc | null)
        : null;
    const naming = admin ? await this.entriesNaming(adminIdentityId!, tenantId) : [];
    if (!admin || (!isLinkedAdminIdentity(admin) && naming.length === 0)) {
      throw new ConflictException(ADMIN_GONE);
    }
    const liveTier = admin.adminTier ?? tierOfEntries(admin, naming);
    if (!allows(liveTier)) await refuse(liveTier);
  }

  /**
   * assertMayChange for a request that names many identities (a bulk batch, a seed): each entry
   * (its position or id, never a name or address) with the identities it would change. Every
   * refused identity is audited (with its entry), then one 403 names the refused entries and the
   * roles their tiers need; nothing has started then.
   */
  async assertMayChangeEach(
    targets: Array<{ entry: string; identityIds: Array<string | undefined> }>,
    requester: AdminTierRequester | undefined,
    operation: string,
  ): Promise<void> {
    const refusedEntries: string[] = [];
    const tiers = new Set<string | undefined>();
    const audited = new Set<string>();
    for (const { entry, identityIds } of targets) {
      let refusedHere = false;
      for (const id of new Set(identityIds)) {
        const refused = await this.refusalOf(id, requester);
        if (!refused) continue;
        refusedHere = true;
        tiers.add(refused.tier);
        if (audited.has(refused.identityId)) continue;
        audited.add(refused.identityId);
        await this.auditRefusal(refused, requester, operation, 'change', entry);
      }
      if (refusedHere) refusedEntries.push(entry);
    }
    if (refusedEntries.length === 0) return;
    const needs = [...tiers]
      .sort()
      .map((tier) =>
        tier
          ? adminTierRefusal(tier)
          : 'An admin account whose tier is not recorded needs the super-admin role.',
      );
    throw new ForbiddenException(
      `Not started: ${refusedEntries.join(', ')} would change a linked admin account the ` +
        `caller's roles may not change. ${needs.join(' ')} Only a user with that role may ` +
        'start it.',
    );
  }

  /**
   * The refusal for the requester's change of the identity, else null: null for an id that is no
   * ObjectId, names no identity in the tenant or no linked admin identity, or whose tier the
   * requester's roles allow. A tier that cannot be told needs super-admin.
   */
  private async findTargetIdentity(identifier: string, tenantId: string): Promise<AdminDoc | null> {
    const select = '_id parentIdentityId adminTier profile.employmentType profile.sourceSystem';
    if (isValidObjectId(identifier)) {
      return (await this.identityModel
        .findOne({ _id: identifier, tenantId })
        .select(select)
        .lean()
        .exec()) as AdminDoc | null;
    }

    const key = identifier.trim();
    if (!key) return null;
    const filters: Record<string, unknown>[] = [];
    if (key.includes('@')) {
      const normalized = normalizeEmail(key);
      filters.push(
        { tenantId, ...NOT_DELETED, 'profile.email': normalized },
        {
          tenantId,
          ...NOT_DELETED,
          'profile.email': { $regex: `^${escapeRegex(normalized)}$`, $options: 'i' },
        },
        emailCaseConflictFilter(tenantId, key),
      );
    }
    filters.push({ tenantId, ...NOT_DELETED, 'sources.externalId': key });

    for (const filter of filters) {
      const found = (await this.identityModel
        .findOne(filter)
        .select(select)
        .lean()
        .exec()) as AdminDoc | null;
      if (found) return found;
    }
    return null;
  }

  private async refusalOf(
    identityId: string | undefined,
    requester: AdminTierRequester | undefined,
  ): Promise<{ identityId: string; tier?: string } | null> {
    if (!identityId) return null;
    const tenantId = getCurrentTenantId();
    const admin = await this.findTargetIdentity(identityId, tenantId);
    if (!admin) return null;
    const resolvedId = String(admin._id);
    const naming = await this.entriesNaming(resolvedId, tenantId);
    if (!isLinkedAdminIdentity(admin) && naming.length === 0) return null;

    const tier = admin.adminTier ?? tierOfEntries(admin, naming);
    const roles = requester?.roles ?? [];
    if (tier ? mayCreateAdminTier(roles, tier) : roles.includes(SUPER_ADMIN)) return null;
    return { identityId: resolvedId, ...(tier ? { tier } : {}) };
  }

  /** The warning audit entry of a refusal: the requester as actor, ids and tier, no address. */
  private async auditRefusal(
    refused: { identityId: string; tier?: string },
    requester: AdminTierRequester | undefined,
    operation: string,
    kind: RefusedKind,
    entry?: string,
  ): Promise<void> {
    const { identityId, tier } = refused;
    const subject = {
      change: 'Change of',
      request: 'Access request for',
      review: 'Review decision on',
    }[kind];
    await this.auditService.log({
      action: kind === 'request' ? 'ADMIN_ACCOUNT_REQUEST_REFUSED' : 'ADMIN_ACCOUNT_CHANGE_REFUSED',
      severity: 'warning',
      actor: requester?.email || requester?.sub || 'unknown',
      resourceType: 'identity',
      resourceId: identityId,
      resourceName: identityId,
      description:
        `${subject} admin identity ${identityId} ` +
        `refused: it is ${tier ? `a ${tier}` : 'an'} admin account, which the requester's roles ` +
        'may not create.',
      payload: {
        metadata: {
          identityId,
          ...(tier ? { adminTier: tier } : {}),
          requiredRoles: tier ? [...adminTierRoles(tier)] : [SUPER_ADMIN],
          operation,
          ...(entry ? { entry } : {}),
        },
      },
      tenantId: getCurrentTenantId(),
    });
  }

  /**
   * The incoming identity of the identity's open conflict (conflictDetails.incomingIdentityId),
   * which its Merge merges away (POST :id/resolve-conflict), else undefined.
   */
  async conflictIncomingOf(identityId: string): Promise<string | undefined> {
    if (!isValidObjectId(identityId)) return undefined;
    const doc = (await this.identityModel
      .findOne({ _id: identityId, tenantId: getCurrentTenantId() })
      .select('metadata.conflictDetails.incomingIdentityId')
      .lean()
      .exec()) as { metadata?: { conflictDetails?: { incomingIdentityId?: unknown } } } | null;
    const incoming = doc?.metadata?.conflictDetails?.incomingIdentityId;
    return typeof incoming === 'string' && incoming !== '' ? incoming : undefined;
  }

  /**
   * The hooks of a Hub upsert (saveOrUpdate) a person's request makes (POST /identity): the
   * identity the write would change or flag goes through assertMayChange before the first write,
   * so a refusal leaves it as it was. A write that mints a new identity is not checked.
   */
  hubWriteGuard(
    requester: AdminTierRequester | undefined,
    operation: string,
  ): { beforeWrite: HubBeforeWrite; beforeConflictFlag: HubBeforeConflictFlag } {
    return {
      beforeWrite: async (before) => this.assertMayChange(before?.id, requester, operation),
      beforeConflictFlag: async (flags) => this.assertMayChange(flags.id, requester, operation),
    };
  }

  /** The people whose linkedAdminAccounts name the identity, with those entries. */
  private async entriesNaming(
    identityId: string,
    tenantId: string,
  ): Promise<Array<{ personId: string; tiers: Array<string | undefined> }>> {
    const people = (await this.identityModel
      .find({ tenantId, 'linkedAdminAccounts.identityId': identityId, _id: { $ne: identityId } })
      .select('_id linkedAdminAccounts')
      .lean()
      .exec()) as unknown as Array<{
      _id: unknown;
      linkedAdminAccounts?: Array<{ identityId: string; adminTier?: string }>;
    }>;
    return people.map((p) => ({
      personId: String(p._id),
      tiers: (p.linkedAdminAccounts ?? [])
        .filter((la) => la.identityId === identityId)
        .map((la) => la.adminTier),
    }));
  }
}

/** The one tier the owner's entries name, else undefined (none, or entries that disagree). */
function tierOfEntries(
  admin: AdminDoc,
  naming: Array<{ personId: string; tiers: Array<string | undefined> }>,
): string | undefined {
  const tiers = naming
    .filter((n) => ownsLinkedAdmin(admin, n.personId, [{ identityId: String(admin._id) }]))
    .flatMap((n) => n.tiers);
  const distinct = new Set(tiers);
  if (distinct.size !== 1) return undefined;
  return tiers[0];
}

/** The 403 of a refused decision on an access review item of a linked admin account. */
function reviewRefusal(tier: string | undefined): string {
  if (!tier) {
    return (
      'Not decided: this item reviews an admin account whose tier is not recorded, and only the ' +
      'super-admin role may decide it.'
    );
  }
  return (
    `Not decided: this item reviews a ${tier} admin account, and ${adminTierRefusal(tier)} ` +
    'Only a user with that role may decide it.'
  );
}

function refusalMessage(tier: string | undefined, kind: AdminTierChangeKind): string {
  const subject =
    kind === 'change'
      ? 'Not changed: this identity'
      : 'Access request not ' + 'created: the identity';
  const act = kind === 'change' ? 'change it' : 'request access for it';
  if (!tier) {
    return (
      `${subject} is an admin account whose tier is not recorded, and only the super-admin ` +
      `role may ${act}.`
    );
  }
  return (
    `${subject} is a ${tier} admin account, and ${adminTierRefusal(tier)} Only a user with ` +
    `that role may ${act}.`
  );
}
