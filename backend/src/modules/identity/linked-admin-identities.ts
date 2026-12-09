/**
 * A person's live linked admin identities (PAM), not soft-deleted, in this tenant, oldest first,
 * each with its email (its UPN). One rule says whose an admin identity is (ownsLinkedAdmin): the
 * person's when its own `parentIdentityId` names the person, or when it has none and an entry of
 * the person's `linkedAdminAccounts` names it. One whose `parentIdentityId` names someone else is
 * never the person's, whatever an entry says; the read reports such an entry as `foreign`.
 *
 * Offboarding the person offboards them first (PrivilegedAccessService.readLiveLinkedAdmins, the
 * getLinkedAdminIdentities activity, which puts a foreign entry on record and leaves that identity
 * alone), and a person is never deleted while one is live: the offboarding workflow reads them
 * again right before the delete, and closing the last failed target of the person's offboarding
 * by hand (LeaverManualRemovalService) refuses while one is live. The offboard impact
 * (GET /identity/:id/offboard-impact) names them from the same read (findLiveLinkedAdminAccounts).
 * A mover run plans what it removes from them by the same read too (findLiveLinkedAdminIdentities),
 * and its removal accepts an admin identity only when isLinkedAdminOf holds (the same rule, and an
 * ADMIN_ACCOUNT). The HR mover batch list names their tiers per member (liveLinkedAdminTiersOf,
 * the same rule for many people). Onboarding's pick of a tier's admin identity
 * (PrivilegedAccessService.createLinkedAdminIdentity) follows it as well.
 */
import { isValidObjectId, type Model } from 'mongoose';
import { EmploymentType } from '@shared/dtos/standard-user.dto';
import { isLinkedAdminProfile } from '@shared/utils/linked-admin-profile';
import type { IdentityDocument, LinkedAccount, ProvisioningState } from './schemas/identity.schema';
import { NOT_DELETED } from './identity.constants';

export {
  LINKED_ADMIN_ENTRY_INDEX,
  LINKED_ADMIN_ENTRY_INDEX_KEY,
  LINKED_ADMIN_ENTRY_INDEX_OPTIONS,
} from './linked-admin-entry-index';

export const UNTIERED_ADMIN_TIER = 'UNTIERED';

export interface LiveLinkedAdmin {
  identityId: string;
  email: string;
}

/**
 * A live linked admin account as the offboard impact names it: its identity id and tier, as the
 * person's admin accounts are shown elsewhere (Access tab), no address.
 */
export interface LiveLinkedAdminAccount {
  identityId: string;
  adminTier?: string;
}

/**
 * A live linked admin identity as a mover run plans it: its tier (the identity's, else the one the
 * person's entry names) and what provisionedSystems reads.
 */
export interface LiveLinkedAdminIdentity {
  identityId: string;
  adminTier?: string;
  provisioning?: ProvisioningState[];
  sources?: LinkedAccount[];
}

interface LinkedAdminDoc {
  _id: unknown;
  parentIdentityId?: string | null;
  profile?: { email?: string };
  adminTier?: string;
  provisioning?: ProvisioningState[];
  sources?: LinkedAccount[];
}

/**
 * An entry of the person's linkedAdminAccounts that names a live admin identity whose own
 * parentIdentityId is someone else: a broken link, which no answer of this read follows.
 */
export interface ForeignLinkedAdmin {
  identityId: string;
  parentIdentityId: string;
}

/**
 * Whether `admin` is the person's linked admin identity (see the file comment): its own
 * parentIdentityId names the person, or it has none and an entry of the person (`entries`) names
 * it. The caller reads it live and in the tenant.
 */
export function ownsLinkedAdmin(
  admin: { _id: unknown; parentIdentityId?: string | null },
  personId: string,
  entries: Array<{ identityId: string }> | undefined,
): boolean {
  if (admin.parentIdentityId) return String(admin.parentIdentityId) === personId;
  const id = String(admin._id);
  return id !== personId && (entries ?? []).some((la) => la.identityId === id);
}

/**
 * The one read every answer comes from, so the impact, the offboarding and the mover cannot
 * drift: the person's admin identities (ownsLinkedAdmin), the person's entries and the entries
 * that name another person's admin identity (`foreign`). `fields` adds to what it selects.
 */
export async function readLiveLinkedAdmins(
  identityModel: Model<IdentityDocument>,
  parentIdentityId: string,
  tenantId: string,
  fields = '',
): Promise<{
  admins: LinkedAdminDoc[];
  entries: Array<{ identityId: string; adminTier?: string }>;
  foreign: ForeignLinkedAdmin[];
}> {
  const parent = await identityModel
    .findOne({ _id: parentIdentityId, tenantId })
    .select('linkedAdminAccounts')
    .lean()
    .exec();
  const entries = parent?.linkedAdminAccounts ?? [];
  const entryIds = entries
    .map((la) => la.identityId)
    .filter((id) => isValidObjectId(id) && id !== parentIdentityId);
  const admins = (await identityModel
    .find({
      tenantId,
      ...NOT_DELETED,
      $or: [{ parentIdentityId }, { _id: { $in: entryIds } }],
    })
    .select(`_id parentIdentityId profile.email adminTier ${fields}`.trim())
    .sort({ _id: 1 })
    .lean()
    .exec()) as unknown as LinkedAdminDoc[];
  return {
    admins: admins.filter((admin) => ownsLinkedAdmin(admin, parentIdentityId, entries)),
    entries,
    foreign: admins
      .filter((admin) => String(admin._id) !== parentIdentityId)
      .filter((admin) => !ownsLinkedAdmin(admin, parentIdentityId, entries))
      .map((admin) => ({
        identityId: String(admin._id),
        parentIdentityId: String(admin.parentIdentityId),
      })),
  };
}

export async function findLiveLinkedAdmins(
  identityModel: Model<IdentityDocument>,
  parentIdentityId: string,
  tenantId: string,
): Promise<LiveLinkedAdmin[]> {
  const { admins } = await readLiveLinkedAdmins(identityModel, parentIdentityId, tenantId);
  return admins.map((admin) => ({
    identityId: String(admin._id),
    email: admin.profile?.email ?? '',
  }));
}

/**
 * The same accounts as findLiveLinkedAdmins, each with its tier (the admin identity's, else the
 * one the person's linkedAdminAccounts entry names): what the offboard impact lists.
 */
export async function findLiveLinkedAdminAccounts(
  identityModel: Model<IdentityDocument>,
  parentIdentityId: string,
  tenantId: string,
): Promise<LiveLinkedAdminAccount[]> {
  const { admins, entries } = await readLiveLinkedAdmins(identityModel, parentIdentityId, tenantId);
  const entryTier = new Map(entries.map((la) => [la.identityId, la.adminTier]));
  return admins.map((admin) => {
    const identityId = String(admin._id);
    const adminTier = admin.adminTier ?? entryTier.get(identityId);
    return adminTier ? { identityId, adminTier } : { identityId };
  });
}

/**
 * The same accounts as findLiveLinkedAdmins, each with its tier as findLiveLinkedAdminAccounts
 * gives it and its provisioning entries and sources: what a mover run removes privileged access
 * from (LinkedAdminChangeService). Onboarding grants to an admin identity a linkedAdminAccounts
 * entry names, so one without its own parentIdentityId or adminTier is among them.
 */
export async function findLiveLinkedAdminIdentities(
  identityModel: Model<IdentityDocument>,
  parentIdentityId: string,
  tenantId: string,
): Promise<LiveLinkedAdminIdentity[]> {
  const { admins, entries } = await readLiveLinkedAdmins(
    identityModel,
    parentIdentityId,
    tenantId,
    'provisioning sources',
  );
  const entryTier = new Map(entries.map((la) => [la.identityId, la.adminTier]));
  return admins.map((admin) => {
    const identityId = String(admin._id);
    const adminTier = admin.adminTier ?? entryTier.get(identityId);
    return {
      identityId,
      ...(adminTier ? { adminTier } : {}),
      provisioning: admin.provisioning ?? [],
      sources: admin.sources ?? [],
    };
  });
}

/**
 * Whether `admin` is a linked admin account of the person `personId` (whose linkedAdminAccounts
 * entries are `entries`): an ADMIN_ACCOUNT identity the person owns by ownsLinkedAdmin (its own
 * parentIdentityId is the person, or it has none and an entry of the person names it). One whose
 * parentIdentityId names someone else is not, whatever an entry says. The caller reads it live
 * and in the tenant.
 */
export function isLinkedAdminOf(
  admin: {
    _id: unknown;
    parentIdentityId?: string | null;
    profile?: { employmentType?: string } | null;
  },
  personId: string,
  entries: Array<{ identityId: string }> | undefined,
): boolean {
  if (admin.profile?.employmentType !== EmploymentType.ADMIN_ACCOUNT) return false;
  return ownsLinkedAdmin(admin, personId, entries);
}

/**
 * Whether the identity is a linked admin identity (PAM) by its own document: it has a
 * parentIdentityId, or its profile is one PrivilegedAccessService creates (ADMIN_ACCOUNT from
 * `euroid-pam`). The privileged access module owns its state; SCIM writes to none
 * (ScimUsersController, which also asks isNamedAsLinkedAdmin). An ADMIN_ACCOUNT of another source
 * without a parent (the EuroID platform admins machine-identity-sync.service.ts mirrors) is not
 * one, unless a person's entry names it.
 */
export function isLinkedAdminIdentity(identity: {
  parentIdentityId?: string | null;
  profile?: { employmentType?: string; sourceSystem?: string } | null;
}): boolean {
  return Boolean(identity.parentIdentityId) || isLinkedAdminProfile(identity.profile ?? {});
}

/**
 * Whether the identity `identityId` names in the tenant is a linked admin identity, as
 * AdminTierChangeCheckService takes one: isLinkedAdminIdentity by its stored document, or an
 * entry of some person's linkedAdminAccounts names it (isNamedAsLinkedAdmin). Reconciliation asks
 * it for an identity with a drift (its page of identities carries the profile only) and leaves
 * such an identity's target accounts to privileged access. At most two queries.
 */
export async function isLinkedAdminIdentityById(
  identityModel: Model<IdentityDocument>,
  identityId: string,
  tenantId: string,
): Promise<boolean> {
  if (!isValidObjectId(identityId)) return false;
  const identity = (await identityModel
    .findOne({ _id: identityId, tenantId })
    .select('parentIdentityId profile.employmentType profile.sourceSystem')
    .lean()
    .exec()) as {
    parentIdentityId?: string | null;
    profile?: { employmentType?: string; sourceSystem?: string };
  } | null;
  if (identity && isLinkedAdminIdentity(identity)) return true;
  return isNamedAsLinkedAdmin(identityModel, identityId, tenantId);
}

/**
 * The person an admin identity belongs to, as privileged sessions take it (activation,
 * deactivation, the session state, the sweeps, the list): its own parentIdentityId, else, for
 * an ADMIN_ACCOUNT (as isLinkedAdminOf requires), the one identity of the tenant, deleted or
 * live, whose linkedAdminAccounts entry names it (ownsLinkedAdmin, the rule onboarding and
 * offboarding follow). Undefined for none or two, and for an identity of any other type an entry
 * names: an entry never makes a person's identity someone's admin account. The caller passes
 * `profile.employmentType`; without it no entry is taken. A parent link that names someone else
 * wins over any entry.
 */
export async function linkedAdminParentId(
  identityModel: Model<IdentityDocument>,
  admin: {
    _id: unknown;
    parentIdentityId?: string | null;
    profile?: { employmentType?: string } | null;
  },
  tenantId: string,
): Promise<string | undefined> {
  if (admin.parentIdentityId) return String(admin.parentIdentityId);
  if (admin.profile?.employmentType !== EmploymentType.ADMIN_ACCOUNT) return undefined;
  const id = String(admin._id);
  const naming = await identityModel
    .find({ tenantId, _id: { $ne: id }, 'linkedAdminAccounts.identityId': id })
    .select('_id')
    .limit(2)
    .lean()
    .exec();
  return naming.length === 1 ? String(naming[0]._id) : undefined;
}

/**
 * Whose linked admin identity `adminIdentityId` is, for an access review that reviews it under
 * its owner. `linked` as isLinkedAdminIdentityById decides it. The owner is the live person its
 * own parentIdentityId names, or, for one without a parent link, the one live person whose
 * linkedAdminAccounts entry names it (ownsLinkedAdmin); a deleted parent, or two people naming it,
 * give no owner. Every query names the tenant.
 */
export async function findLinkedAdminOwner(
  identityModel: Model<IdentityDocument>,
  adminIdentityId: string,
  tenantId: string,
): Promise<{ linked: boolean; ownerId?: string }> {
  if (!(await isLinkedAdminIdentityById(identityModel, adminIdentityId, tenantId))) {
    return { linked: false };
  }
  const admin = (await identityModel
    .findOne({ _id: adminIdentityId, tenantId })
    .select('parentIdentityId')
    .lean()
    .exec()) as { parentIdentityId?: string | null } | null;
  if (admin?.parentIdentityId) {
    const parentId = String(admin.parentIdentityId);
    const parent = isValidObjectId(parentId)
      ? await identityModel
          .findOne({ _id: parentId, tenantId, ...NOT_DELETED })
          .select('_id')
          .lean()
          .exec()
      : null;
    return parent ? { linked: true, ownerId: String(parent._id) } : { linked: true };
  }
  const naming = await identityModel
    .find({
      tenantId,
      ...NOT_DELETED,
      _id: { $ne: adminIdentityId },
      'linkedAdminAccounts.identityId': adminIdentityId,
    })
    .select('_id')
    .limit(2)
    .lean()
    .exec();
  return naming.length === 1 ? { linked: true, ownerId: String(naming[0]._id) } : { linked: true };
}

/**
 * Per person, the tiers of their live linked admin identities as findLiveLinkedAdminAccounts
 * names them (ownsLinkedAdmin: the parent link, or an entry of the person for an identity without
 * a parent; the identity's tier or else the entry's),
 * sorted and without duplicates, `[]` for none: two queries for all of them (the HR mover batch
 * list, whose approval's runs remove privileged access from exactly these accounts).
 */
export async function liveLinkedAdminTiersOf(
  identityModel: Model<IdentityDocument>,
  personIds: string[],
  tenantId: string,
): Promise<Map<string, string[]>> {
  const ids = [...new Set(personIds.filter((id) => isValidObjectId(id)))];
  if (ids.length === 0) return new Map();
  const tiers = new Map<string, Set<string>>(ids.map((id) => [id, new Set<string>()]));
  const people = (await identityModel
    .find({ _id: { $in: ids }, tenantId })
    .select('_id linkedAdminAccounts')
    .lean()
    .exec()) as unknown as Array<{
    _id: unknown;
    linkedAdminAccounts?: Array<{ identityId: string; adminTier?: string }>;
  }>;
  /** Admin identity id -> the entries that name it: the person and the entry's tier. */
  const named = new Map<string, Array<{ personId: string; adminTier?: string }>>();
  for (const person of people) {
    const personId = String(person._id);
    for (const la of person.linkedAdminAccounts ?? []) {
      if (!isValidObjectId(la.identityId) || la.identityId === personId) continue;
      named.set(la.identityId, [
        ...(named.get(la.identityId) ?? []),
        { personId, adminTier: la.adminTier },
      ]);
    }
  }
  const admins = (await identityModel
    .find({
      tenantId,
      ...NOT_DELETED,
      $or: [{ parentIdentityId: { $in: ids } }, { _id: { $in: [...named.keys()] } }],
    })
    .select('_id parentIdentityId adminTier')
    .lean()
    .exec()) as unknown as Array<{ _id: unknown; parentIdentityId?: string; adminTier?: string }>;
  for (const admin of admins) {
    const adminId = String(admin._id);
    const entries = named.get(adminId) ?? [];
    const candidates = new Map(entries.map((e) => [e.personId, e.adminTier]));
    const parent = admin.parentIdentityId ? String(admin.parentIdentityId) : undefined;
    if (parent && tiers.has(parent) && !candidates.has(parent)) candidates.set(parent, undefined);
    for (const [personId, entryTier] of candidates) {
      // The entry of the person that names it, if any: ownsLinkedAdmin decides whose it is
      const own = entries.some((e) => e.personId === personId) ? [{ identityId: adminId }] : [];
      if (!ownsLinkedAdmin(admin, personId, own)) continue;
      const tier = admin.adminTier || entryTier || UNTIERED_ADMIN_TIER;
      tiers.get(personId)?.add(tier);
    }
  }
  return new Map([...tiers].map(([id, set]) => [id, [...set].sort()]));
}

/**
 * Whether an entry of some identity's linkedAdminAccounts in the tenant names `identityId`.
 * Onboarding and offboarding take such an identity as that person's admin account (ownsLinkedAdmin)
 * even without a parentIdentityId or the PAM profile, so SCIM refuses to write to it as well. One
 * query, on LINKED_ADMIN_ENTRY_INDEX; an entry of a deleted person counts too (SCIM refuses rather
 * than guess).
 */
export async function isNamedAsLinkedAdmin(
  identityModel: Model<IdentityDocument>,
  identityId: string,
  tenantId: string,
): Promise<boolean> {
  const naming = await identityModel
    .findOne({ tenantId, 'linkedAdminAccounts.identityId': identityId })
    .select('_id')
    .lean()
    .exec();
  return naming !== null && String(naming._id) !== identityId;
}
