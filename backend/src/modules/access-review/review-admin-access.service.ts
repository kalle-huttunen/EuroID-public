/**
 * What a person's linked admin accounts hold, as an access review campaign puts it up for review
 * (AccessReviewCampaignService.activate). An admin-side item is an item of the person: its
 * entitlement carries the admin identity, its tier, the admin account in the target and an
 * `admin-` type (shared/utils/admin-review-types.ts), which a build from before these types
 * records as manual action whatever it is asked.
 *
 * - subjects: the campaign's identities as review subjects. A linked admin identity a campaign
 *   selects (employment type ADMIN_ACCOUNT) is reviewed under its owner, once, and not at all
 *   when the owner is selected too (the owner's review covers all of its admin accounts). One
 *   without a live owner is listed as not reviewed. A platform admin (an ADMIN_ACCOUNT with a
 *   `local-auth` source) and any ADMIN_ACCOUNT that is no linked admin identity stay as they are.
 * - gather: the held rows of the overview (LinkedAdminAccessOverviewService.forPerson) as review
 *   entitlements, and each system that was not read as an unreviewed entry. One map of systems
 *   that gave no answer is shared by the whole activation. An overview that throws becomes one
 *   unreviewed entry for the person: the activation goes on. No item is created for an admin
 *   account itself in a target without readable memberships.
 * - reviewerFor: the first candidate whose console role may create the tier (qualifiedReviewer),
 *   never the person; null when none does, and then no item is created.
 */
import { Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import type { Model } from 'mongoose';
import { normalizeEmail } from '@shared/utils/email';
import type { AdminHeldKind } from '@shared/types/linked-admin-access';
import { adminReviewType } from '@shared/utils/admin-review-types';
import { maskPersonalData } from '../../activities/deprovision-failure';
import { AdminUser, type AdminUserDocument } from '../auth/schemas/admin-user.schema';
import { IdentityService } from '../identity/identity.service';
import { LinkedAdminAccessOverviewService } from '../mover/linked-admin-access-overview.service';
import { projectIdentity, type ProjectedIdentity } from './review-campaign-identities';
import { qualifiedReviewer } from './review-admin-reviewer';
import type { UnreviewedAccess } from './schemas/review-campaign.schema';
import type { ReviewEntitlement } from './schemas/review-item.schema';

/** One identity a campaign reviews, and whether its own access is gathered. */
export interface ReviewSubject {
  user: ProjectedIdentity;
  /** False for an owner selected only through its linked admin identities. */
  ownAccess: boolean;
  /** The admin identities the campaign selected, when it did not select the owner. */
  adminIdentityIds?: string[];
}

/** State one activation shares across its people. */
export interface AdminReviewRun {
  /** Connector -> the first reason of a system that gave no answer. */
  failedSystems: Map<string, string>;
  /** `<address>|<tier>` -> whether that console user may hold an item of the tier. */
  reviewers: Map<string, boolean>;
}

export const newAdminReviewRun = (): AdminReviewRun => ({
  failedSystems: new Map(),
  reviewers: new Map(),
});

const NO_OWNER = 'Its owner is deleted or gone: offboard the admin identity.';

const isPlatformAdmin = (user: ProjectedIdentity) =>
  (user.sources ?? []).some((s) => s.sourceName === 'local-auth');

@Injectable()
export class ReviewAdminAccessService {
  constructor(
    private readonly overview: LinkedAdminAccessOverviewService,
    private readonly identityService: IdentityService,
    // Read only: whether a reviewer's console role may create the item's tier
    @InjectModel(AdminUser.name) private readonly adminUserModel: Model<AdminUserDocument>,
  ) {}

  /** The campaign's identities as review subjects (see the file comment). */
  async subjects(
    users: ProjectedIdentity[],
    tenantId: string,
  ): Promise<{ subjects: ReviewSubject[]; unreviewed: UnreviewedAccess[] }> {
    const selected = new Set(users.map((u) => String(u._id)));
    const subjects: ReviewSubject[] = [];
    const byOwner = new Map<string, ReviewSubject>();
    const unreviewed: UnreviewedAccess[] = [];
    for (const user of users) {
      if (user.employmentType !== 'ADMIN_ACCOUNT' || !user._id || isPlatformAdmin(user)) {
        subjects.push({ user, ownAccess: true });
        continue;
      }
      const adminId = String(user._id);
      const { linked, ownerId } = await this.overview.ownerOf(adminId, tenantId);
      if (!linked) {
        subjects.push({ user, ownAccess: true });
        continue;
      }
      if (ownerId && selected.has(ownerId)) continue;
      const known = ownerId ? byOwner.get(ownerId) : undefined;
      if (known) {
        known.adminIdentityIds!.push(adminId);
        continue;
      }
      const owner = ownerId ? await this.identityService.findIdentityById(ownerId) : null;
      if (!owner || owner.tenantId !== tenantId) {
        const tier = typeof user.adminTier === 'string' ? { adminTier: user.adminTier } : {};
        unreviewed.push({
          identityId: adminId,
          adminIdentityId: adminId,
          ...tier,
          reason: NO_OWNER,
        });
        continue;
      }
      const subject: ReviewSubject = {
        user: projectIdentity(owner),
        ownAccess: false,
        adminIdentityIds: [adminId],
      };
      byOwner.set(ownerId!, subject);
      subjects.push(subject);
    }
    return { subjects, unreviewed };
  }

  /** The people of `personIds` who own a live linked admin identity. */
  peopleWithAdminAccounts(personIds: string[], tenantId: string): Promise<Set<string>> {
    return this.overview.peopleWithAdminAccounts(personIds, tenantId);
  }

  /** What the person's admin accounts hold, as review entitlements (see the file comment). */
  async gather(
    person: ProjectedIdentity,
    tenantId: string,
    run: AdminReviewRun,
    only?: string[],
  ): Promise<{ entitlements: ReviewEntitlement[]; unreviewed: UnreviewedAccess[] }> {
    const identityId = String(person._id);
    let overview: Awaited<ReturnType<LinkedAdminAccessOverviewService['forPerson']>>;
    try {
      overview = await this.overview.forPerson(identityId, tenantId, {
        ...(only ? { only } : {}),
        failedSystems: run.failedSystems,
      });
    } catch (e: unknown) {
      const message = e instanceof Error ? e.message : String(e);
      const reason = maskPersonalData(`The linked admin accounts could not be read: ${message}`);
      return { entitlements: [], unreviewed: [{ identityId, reason }] };
    }
    const entitlements: ReviewEntitlement[] = [];
    const unreviewed: UnreviewedAccess[] = [];
    for (const account of overview?.accounts ?? []) {
      const admin = {
        adminIdentityId: account.adminIdentityId,
        ...(account.adminTier ? { adminTier: account.adminTier } : {}),
      };
      for (const s of account.systems) {
        if (s.outcome === 'read') continue;
        unreviewed.push({
          identityId,
          ...admin,
          system: s.system,
          reason: s.reason ?? `${s.system} was not read.`,
        });
      }
      for (const row of account.rows) {
        if (row.status !== 'held') continue;
        entitlements.push({
          system: row.system,
          type: adminReviewType(row.kind as AdminHeldKind),
          name: row.name,
          ...(row.nativeId ? { nativeId: row.nativeId } : {}),
          ...(row.accountId ? { accountId: row.accountId } : {}),
          ...admin,
          policyManaged: row.grantedBy.length > 0,
        });
      }
    }
    return { entitlements, unreviewed };
  }

  /** The first candidate who may hold an item of the tier, never a self-review; null for none. */
  async reviewerFor(
    candidates: Array<string | undefined>,
    adminTier: string | undefined,
    personEmail: string,
    tenantId: string,
    run: AdminReviewRun,
  ): Promise<{ reviewerId: string; isSelfReview: false } | null> {
    const person = normalizeEmail(personEmail ?? '');
    for (const candidate of candidates) {
      const address = normalizeEmail(candidate ?? '');
      if (!address || address === person) continue;
      const key = `${address}|${adminTier ?? ''}`;
      let ok = run.reviewers.get(key);
      if (ok === undefined) {
        ok = await qualifiedReviewer(
          this.adminUserModel,
          address,
          adminTier,
          personEmail,
          tenantId,
        );
        run.reviewers.set(key, ok);
      }
      if (ok) return { reviewerId: candidate!, isSelfReview: false };
    }
    return null;
  }
}
