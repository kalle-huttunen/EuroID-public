/**
 * A person's admin side: per live linked admin account, what the person's policies grant its
 * tier and what the account holds in each target, joined into rows with a status read from the
 * target. The Access tab reads it on demand (GET /identity/:id/access/admin-accounts, through
 * LinkedAdminAccessReadCache) and an access review campaign reads it at activation.
 *
 * - The accounts are findLiveLinkedAdminIdentities: the person's live linked admin identities as
 *   onboarding and offboarding see them, in the tenant.
 * - The grants are the `add` operations of type group, role or license of the PAM split
 *   (evaluateIntentWithoutSod().adminOperations, the person's access review exclusions applied),
 *   per tier; an operation without a tier counts as TIER_1, as onboarding counts it.
 * - The systems to read are the account's provisioning entries (provisionedSystems), each once.
 *   The entry says where to look, never what is held: each row's status comes from the read
 *   (LinkedAdminHeldAccessService). A system no connector reads memberships in is `not-read`.
 * - A system whose read got no answer is not read again in the same run (`failedSystems`, by
 *   connector): a campaign passes one map through its whole activation.
 * - Held and granted are tied by `suppresses`, the rule that ties a review entitlement to a
 *   policy operation. Roles are named from the entitlement catalog by role definition id.
 *
 * It writes nothing and emits nothing.
 */
import { Inject, Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { isValidObjectId, type Model } from 'mongoose';
import type { StandardUserDto } from '@shared/dtos/standard-user.dto';
import {
  POLICY_DECISION_PORT,
  type IPolicyDecisionPort,
} from '@shared/interfaces/policy-decision.port';
import type {
  AdminAccessOverview,
  AdminAccessRow,
  AdminAccountAccess,
  AdminHeldEntitlement,
  AdminSystemRead,
} from '@shared/types/linked-admin-access';
import { adminRemovalType } from '@shared/utils/admin-review-types';
import { moverConnectorOf } from '@shared/utils/entitlement-delta';
import { normalizeSystemName, sameSystem, systemKey } from '@shared/utils/normalize-system-name';
import { firstRdnValue } from '../access-review/review-target-access.service';
import { ENTRA_SYSTEM } from '../connectors/entra-connector/entra.constants';
import {
  EntitlementCatalog,
  type EntitlementCatalogDocument,
} from '../entitlement-catalog/schemas/entitlement-catalog.schema';
import { NOT_DELETED } from '../identity/identity.constants';
import { provisionedSystems } from '../identity/identity-provisioning.service';
import { IdentityService } from '../identity/identity.service';
import {
  findLinkedAdminOwner,
  findLiveLinkedAdminIdentities,
  isLinkedAdminIdentityById,
  liveLinkedAdminTiersOf,
  type LiveLinkedAdminIdentity,
} from '../identity/linked-admin-identities';
import { Identity, type IdentityDocument } from '../identity/schemas/identity.schema';
import type { ProvisioningOperation } from '../policy/policy-engine.service';
import { suppresses } from '../policy/review-exclusion-match';
import { LinkedAdminHeldAccessService } from './linked-admin-held-access.service';

/** A policy operation of the person's admin side, with its tier. */
export type AdminGrant = ProvisioningOperation & { adminTier: string };

/** One system of an account as read: the read's outcome and, after a read, what it found. */
export interface AdminSystemResult extends AdminSystemRead {
  read?: { accountId: string; held: AdminHeldEntitlement[] };
}

const GRANT_TYPES = new Set(['group', 'role', 'license']);
const DEFAULT_ADMIN_TIER = 'TIER_1';
const GRANT_KIND: Record<string, string> = {
  group: 'group',
  role: 'directory-role',
  license: 'license',
};

export const LICENSE_NOT_READ =
  'EuroID does not read the licenses of an admin account, so whether it holds this one is ' +
  'not known.';
const NOT_PROVISIONED = 'The admin account is not provisioned to this system.';
const UNTIERED_ADMIN_TIER_REASON =
  'No adminTier is recorded on this admin account or its parent entry; policy grants cannot be matched and access reviews require super-admin.';

const toAll = (op: ProvisioningOperation) => normalizeSystemName(op.target) === 'all';

/** The grants of one system: those to it and those to `all`. */
const grantsOf = (grants: AdminGrant[], system: string) =>
  grants.filter((op) => toAll(op) || sameSystem(op.target, system));

const unique = (values: Array<string | undefined>) =>
  [...new Set(values.filter((v): v is string => !!v))].sort();

/**
 * The rows of one admin account (pure): a held entitlement is one row `held` with the policies
 * of the tier's grants for its system that name it (suppresses, with the kind as the entitlement
 * type); a grant no held entitlement matches is one row with its system's status (`not-held`
 * after a read; a license is `unreadable`); a grant for a system the account is not provisioned
 * to is `no-account`.
 */
export function adminAccessRows(
  systems: AdminSystemResult[],
  grants: AdminGrant[],
  roleNames: Map<string, string>,
): AdminAccessRow[] {
  const rows: AdminAccessRow[] = [];
  const matched = new Set<AdminGrant>();
  for (const s of systems) {
    const ofSystem = grantsOf(grants, s.system);
    for (const h of s.read?.held ?? []) {
      const name =
        h.name ??
        (h.kind === 'directory-role' ? roleNames.get(h.nativeId.toLowerCase()) : undefined) ??
        (moverConnectorOf(s.system) === 'ad' ? firstRdnValue(h.nativeId) : h.nativeId);
      const match = {
        id: '',
        campaignId: '',
        systemKey: systemKey(s.system),
        scope: 'entitlement' as const,
        entitlementType: h.kind,
        entitlementName: name,
        entitlementId: h.nativeId,
      };
      const granting = ofSystem.filter((op) => suppresses(match, op));
      granting.forEach((op) => matched.add(op));
      rows.push({
        system: s.system,
        kind: h.kind,
        name,
        nativeId: h.nativeId,
        accountId: s.read!.accountId,
        status: 'held',
        grantedBy: unique(granting.map((op) => op.sourcePolicy)),
        removable: adminRemovalType(s.system, h.kind) !== null,
      });
    }
    for (const op of ofSystem) {
      if (matched.has(op)) continue;
      const kind = GRANT_KIND[op.type];
      const row = {
        system: s.system,
        kind,
        name: grantName(op, roleNames),
        grantedBy: unique([op.sourcePolicy]),
        removable: false,
      };
      if (kind === 'license') {
        rows.push({ ...row, status: 'unreadable', reason: LICENSE_NOT_READ });
      } else if (s.outcome === 'read') {
        rows.push({ ...row, status: 'not-held' });
      } else {
        const status = s.outcome === 'no-account' ? 'no-account' : 'unreadable';
        rows.push({ ...row, status, ...(s.reason ? { reason: s.reason } : {}) });
      }
    }
  }
  // Grants for a system the account is not provisioned to (an `all` grant is covered above)
  for (const op of grants) {
    if (toAll(op) || systems.some((s) => sameSystem(op.target, s.system))) continue;
    rows.push({
      system: op.target,
      kind: GRANT_KIND[op.type],
      name: grantName(op, roleNames),
      status: 'no-account',
      grantedBy: unique([op.sourcePolicy]),
      removable: false,
      reason: NOT_PROVISIONED,
    });
  }
  return rows;
}

function grantName(op: ProvisioningOperation, roleNames: Map<string, string>): string {
  return (op.type === 'role' && roleNames.get(op.targetId.toLowerCase())) || op.targetId;
}

@Injectable()
export class LinkedAdminAccessOverviewService {
  constructor(
    private readonly identityService: IdentityService,
    @Inject(POLICY_DECISION_PORT) private readonly policies: IPolicyDecisionPort,
    // Read only: the person and its live linked admin identities
    @InjectModel(Identity.name) private readonly identityModel: Model<IdentityDocument>,
    // Read only: the names of Entra ID roles, which the target answers by role definition id
    @InjectModel(EntitlementCatalog.name)
    private readonly catalogModel: Model<EntitlementCatalogDocument>,
    private readonly reader: LinkedAdminHeldAccessService,
  ) {}

  /**
   * The person's admin side (see the file comment). Null when no live identity with that id is
   * in the tenant; no account for an identity that is itself a linked admin identity. `only`
   * narrows the accounts read; `failedSystems` (connector -> the first reason) is shared by the
   * caller across calls, and filled here with each system that gave no answer.
   */
  async forPerson(
    personId: string,
    tenantId: string,
    options: { only?: string[]; failedSystems?: Map<string, string> } = {},
  ): Promise<AdminAccessOverview | null> {
    if (!isValidObjectId(personId)) return null;
    const person = await this.identityModel
      .findOne({ _id: personId, tenantId, ...NOT_DELETED })
      .exec();
    if (!person) return null;
    const readAt = new Date().toISOString();
    const empty: AdminAccessOverview = {
      identityId: personId,
      readAt,
      accounts: [],
      withoutAccount: [],
    };
    if (await isLinkedAdminIdentityById(this.identityModel, personId, tenantId)) return empty;

    const grants = await this.grantsOf(person, personId, tenantId);
    const live = await findLiveLinkedAdminIdentities(this.identityModel, personId, tenantId);
    const failed = options.failedSystems ?? new Map<string, string>();
    const accounts: AdminAccountAccess[] = [];
    for (const admin of live) {
      if (options.only && !options.only.includes(admin.identityId)) continue;
      // Loaded as the removal loads it; one that is gone by now is left out
      const doc = await this.identityService.findIdentityById(admin.identityId);
      if (!doc || doc.tenantId !== tenantId) continue;
      accounts.push(await this.account(admin, doc, grants, tenantId, failed));
    }
    const tiers = new Set(live.map((a) => a.adminTier));
    const withoutAccount = [...new Set(grants.map((g) => g.adminTier))]
      .filter((tier) => !tiers.has(tier))
      .sort()
      .map((adminTier) => ({
        adminTier,
        granted: grants
          .filter((g) => g.adminTier === adminTier)
          .map((g) => ({
            system: g.target,
            kind: GRANT_KIND[g.type],
            name: g.targetId,
            grantedBy: unique([g.sourcePolicy]),
          })),
      }));
    return { identityId: personId, readAt, accounts, withoutAccount };
  }

  /** The people of `personIds` who own a live linked admin identity: two queries. */
  async peopleWithAdminAccounts(personIds: string[], tenantId: string): Promise<Set<string>> {
    const tiers = await liveLinkedAdminTiersOf(this.identityModel, personIds, tenantId);
    return new Set([...tiers].filter(([, list]) => list.length > 0).map(([id]) => id));
  }

  /** Whose linked admin identity it is (findLinkedAdminOwner). */
  ownerOf(
    adminIdentityId: string,
    tenantId: string,
  ): Promise<{ linked: boolean; ownerId?: string }> {
    return findLinkedAdminOwner(this.identityModel, adminIdentityId, tenantId);
  }

  private async grantsOf(
    person: IdentityDocument,
    personId: string,
    tenantId: string,
  ): Promise<AdminGrant[]> {
    const profile = await this.identityService.buildProfileWithContractsForPolicy(person);
    // The person's id lets the evaluation apply the person's access review exclusions
    const { adminOperations } = await this.policies.evaluateIntentWithoutSod(
      { ...profile, _id: personId } as unknown as StandardUserDto,
      tenantId,
    );
    return adminOperations
      .filter((op) => op.action === 'add' && GRANT_TYPES.has(op.type))
      .map((op) => ({ ...op, adminTier: op.adminTier ?? DEFAULT_ADMIN_TIER }));
  }

  private async account(
    admin: LiveLinkedAdminIdentity,
    doc: IdentityDocument,
    allGrants: AdminGrant[],
    tenantId: string,
    failed: Map<string, string>,
  ): Promise<AdminAccountAccess> {
    const systems: AdminSystemResult[] = [];
    for (const system of provisionedSystems(admin)) {
      if (systems.some((s) => sameSystem(s.system, system))) continue;
      systems.push(await this.readSystem(system, doc, tenantId, failed));
    }
    const grants = admin.adminTier ? allGrants.filter((g) => g.adminTier === admin.adminTier) : [];
    const roleIds = systems.flatMap((s) =>
      (s.read?.held ?? []).filter((h) => h.kind === 'directory-role').map((h) => h.nativeId),
    );
    roleIds.push(...grants.filter((g) => g.type === 'role').map((g) => g.targetId));
    const roleNames = await this.roleNames(roleIds, tenantId);
    return {
      adminIdentityId: admin.identityId,
      ...(admin.adminTier
        ? { adminTier: admin.adminTier }
        : { tierMissing: UNTIERED_ADMIN_TIER_REASON }),
      systems: systems.map(({ system, outcome, reason }) => ({
        system,
        outcome,
        ...(reason ? { reason } : {}),
      })),
      rows: adminAccessRows(systems, grants, roleNames),
    };
  }

  private async readSystem(
    system: string,
    doc: IdentityDocument,
    tenantId: string,
    failed: Map<string, string>,
  ): Promise<AdminSystemResult> {
    const connector = moverConnectorOf(system);
    if (!connector) {
      return {
        system,
        outcome: 'not-read',
        reason: `EuroID reads no memberships in ${system}: review the admin account there by hand.`,
      };
    }
    const earlier = failed.get(connector);
    if (earlier !== undefined) {
      return {
        system,
        outcome: 'unreadable',
        reason: `Not read: ${system} did not answer earlier in this run (${earlier}).`,
      };
    }
    const read = await this.reader.read(connector, doc, tenantId);
    if (read.outcome === 'read') {
      return { system, outcome: 'read', read: { accountId: read.accountId, held: read.held } };
    }
    if (read.outcome === 'unreadable' && read.transport) failed.set(connector, read.reason);
    return { system, outcome: read.outcome, reason: read.reason };
  }

  /** Catalog names of Entra ID roles by role definition id (lower case), one query. */
  private async roleNames(ids: string[], tenantId: string): Promise<Map<string, string>> {
    if (ids.length === 0) return new Map();
    const entries = (await this.catalogModel
      .find({ tenantId, system: ENTRA_SYSTEM, nativeId: { $in: [...new Set(ids)] } })
      .select('nativeId name')
      .lean()
      .exec()) as Array<{ nativeId?: string; name: string }>;
    return new Map(
      entries.filter((e) => e.nativeId).map((e) => [e.nativeId!.toLowerCase(), e.name]),
    );
  }
}
