/**
 * The identities a person's batch request would change, resolved before anything starts, for the
 * admin tier rule (AdminTierChangeCheckService, review findings 3 and 4, 2026-12-01): POST
 * /bulk-provisioning/start, the batch provision routes, POST /reconciliation/distributed-transaction
 * and (by id and email, assertMayChangeNamed) the drift corrections. Each user object names
 * - the identity its Hub write would change or flag, found by the Hub upsert itself
 *   (hubWriteTarget below: the same lookups, stopped before the first write),
 * - the live identity that has its email (a bulk DISABLE or DELETE addresses the account in a
 *   target system by email, whatever identity the Hub write picks),
 * - the identity its `_id` names, when it carries one.
 * A refusal names the entries by position or id and starts nothing.
 */
import { Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { isValidObjectId, type Model } from 'mongoose';
import { getCurrentTenantId } from '@infrastructure/multi-tenancy/tenant-context.helper';
import type { StandardUserDto } from '@shared/dtos/standard-user.dto';
import { normalizeEmail } from '@shared/utils/email';
import { PAM_SOURCE_SYSTEM } from '@shared/utils/linked-admin-profile';
import {
  AdminTierChangeCheckService,
  type AdminTierRequester,
} from './admin-tier-change-check.service';
import { IdentityCorrelationService } from './identity-correlation.service';
import { DeletedIdentityRowIgnored } from './deleted-identity-rows';
import { IdentityLimitReached } from './identity-limit';
import { NOT_DELETED } from './identity.constants';
import { Identity, type IdentityDocument } from './schemas/identity.schema';

/** Every tier lists super-admin, and a tier not recorded needs it (admin-tier-roles.ts). */
const PASSES_EVERY_TIER = 'super-admin';

/** Thrown by the probe's hooks to stop the Hub upsert before its first write. */
class ProbeStop extends Error {}

/** One entry of a batch: how a refusal names it, and the user object it writes. */
export interface AdminTierUserEntry {
  entry: string;
  user: StandardUserDto | Record<string, unknown>;
}

@Injectable()
export class AdminTierTargetsService {
  constructor(
    @InjectModel(Identity.name) private readonly identityModel: Model<IdentityDocument>,
    private readonly correlation: IdentityCorrelationService,
    private readonly check: AdminTierChangeCheckService,
  ) {}

  /**
   * Throws 403 (AdminTierChangeCheckService.assertMayChangeEach) when an entry's user names a
   * linked admin identity whose tier the requester's roles may not create. A requester whose
   * roles pass every tier, and a tenant without a linked admin identity, are not resolved.
   */
  async assertMayWriteUsers(
    entries: AdminTierUserEntry[],
    requester: AdminTierRequester | undefined,
    operation: string,
  ): Promise<void> {
    if (requester?.roles?.includes(PASSES_EVERY_TIER)) return;
    if (entries.length === 0 || !(await this.tenantHasAdminIdentity())) return;
    const targets = [];
    for (const { entry, user } of entries) {
      targets.push({ entry, identityIds: await this.identitiesOf(user) });
    }
    await this.check.assertMayChangeEach(targets, requester, operation);
  }

  /**
   * assertMayWriteUsers for entries that name an identity by id or email only (a drift's identity,
   * whose account a correction writes): the identity of the id and the live one with the email.
   */
  async assertMayChangeNamed(
    entries: Array<{ entry: string; identityId?: string; email?: string }>,
    requester: AdminTierRequester | undefined,
    operation: string,
  ): Promise<void> {
    if (requester?.roles?.includes(PASSES_EVERY_TIER)) return;
    if (entries.length === 0 || !(await this.tenantHasAdminIdentity())) return;
    const targets = [];
    for (const { entry, identityId, email } of entries) {
      targets.push({ entry, identityIds: await this.named(identityId, email) });
    }
    await this.check.assertMayChangeEach(targets, requester, operation);
  }

  /** The identities the user object names (see the file comment). */
  async identitiesOf(user: StandardUserDto | Record<string, unknown>): Promise<string[]> {
    const { _id: own, email } = user as { _id?: unknown; email?: unknown };
    const ids = await this.named(own, email);
    const target = await this.hubWriteTarget(user as StandardUserDto);
    if (target) ids.push(target);
    return [...new Set(ids)];
  }

  /** The identity of the id (an ObjectId) and the live identity of the tenant with the email. */
  private async named(id: unknown, email: unknown): Promise<string[]> {
    const ids: string[] = [];
    if (typeof id === 'string' && isValidObjectId(id)) ids.push(id);
    if (typeof email === 'string' && email.trim() !== '') {
      const holder = await this.identityModel
        .findOne({
          tenantId: getCurrentTenantId(),
          'profile.email': normalizeEmail(email),
          ...NOT_DELETED,
        })
        .select('_id')
        .lean()
        .exec();
      if (holder) ids.push(String(holder._id));
    }
    return ids;
  }

  /**
   * The existing identity the Hub upsert of `user` would write or flag first, else null (it would
   * mint one, or write nothing). Runs the upsert on a copy with hooks that stop it before its first
   * write (IdentityCorrelationService.ensureIdentityFromUser calls one of them before any write
   * on every path, and every path reaches at most one existing identity). A record of a deleted
   * identity that is no rehire, and a full tenant, write nothing: null. Other errors propagate
   * (unreadable correlation settings: 503, as the write itself would answer).
   */
  private async hubWriteTarget(user: StandardUserDto): Promise<string | null> {
    let target: string | null = null;
    const stop = async (id: string | null) => {
      target = id;
      throw new ProbeStop();
    };
    try {
      await this.correlation.ensureIdentityFromUser(
        structuredClone(user),
        undefined,
        async (before) => stop(before?.id ?? null),
        async (flags) => stop(flags.id),
      );
    } catch (err: unknown) {
      if (err instanceof ProbeStop) return target;
      if (err instanceof DeletedIdentityRowIgnored || err instanceof IdentityLimitReached) {
        return null;
      }
      throw err;
    }
    return target;
  }

  /** Whether the tenant has any identity isLinkedAdminIdentity or a linkedAdminAccounts entry names. */
  private async tenantHasAdminIdentity(): Promise<boolean> {
    const found = await this.identityModel
      .exists({
        tenantId: getCurrentTenantId(),
        $or: [
          { parentIdentityId: { $nin: [null, ''] } },
          { 'profile.employmentType': 'ADMIN_ACCOUNT', 'profile.sourceSystem': PAM_SOURCE_SYSTEM },
          { 'linkedAdminAccounts.0': { $exists: true } },
        ],
      })
      .exec();
    return found !== null;
  }
}
