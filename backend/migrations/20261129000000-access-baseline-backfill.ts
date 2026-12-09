/**
 * Migration: give live identities that have a SYNCED Entra ID provisioning entry and no access
 * baseline their first baseline.
 *
 * Onboarding records an identity's access baseline (`accessBaseline`, the profile its access was
 * applied with) at its first SYNCED target. Bulk provisioning marked the Entra ID entry SYNCED
 * (HX-E4, and migration 20261126000007 for the identities provisioned before) but recorded no
 * baseline, and the HR-sync mover skips an identity without one (`movers.withoutBaseline`), so an
 * HR department change for such a person did not reach Entra ID. From this release a bulk CREATE
 * or UPDATE records it (recordEntraSynced); this records it for the identities provisioned before:
 * every identity, in every tenant, that is not soft-deleted, has an Entra ID provisioning entry
 * (`entra-id`, `entra`, `entraid`, any case) that is SYNCED, and has no `accessBaseline`.
 *
 * The baseline is built as IdentityOnionService.recordInitialAccessBaseline builds it: the
 * identity as Mongoose reads it (schema defaults included), its policy profile under the tenant's
 * HR source tags (policyProfileOf), the keys no access policy reads left out (toAccessBaseline),
 * `recordedBy: 'provisioning'`. Each write applies only while the identity still has no
 * baseline, so a baseline a mover run recorded meanwhile stays. Rerunning it changes nothing.
 *
 * What it cannot get right: the baseline is the profile now. Bulk provisioning writes the
 * account's attributes and applies no policy access, so what a bulk-provisioned account holds in
 * Entra ID was assigned outside EuroID; an identity onboarded before the baseline existed holds
 * what its onboarding profile gave. A person who held department A's access and moved to B in HR
 * before the migration gets B as the baseline; the HR-sync mover then finds the access already
 * matching (hrMoverCandidate) and never removes A's Entra ID access, and a later move from B to C
 * removes only what B gave. Reconciliation does not show it either: it compares account state and
 * the display name, never group memberships (compareAccountState). So each baseline written here
 * carries `backfilledAt`, and the output names each such identity by id, per tenant. Operator
 * step (docs/DEPLOYMENT.md, item 23): once every worker runs the new build, a policy-admin starts
 * the check of backfilled baselines (HR movers tab, [Check accounts], or
 * POST /api/v1/movers/baseline-verification/run) and decides the identities it lists; the check
 * removes nothing without that decision (modules/mover/docs/ARCHITECTURE.md, "Backfilled
 * baselines"). The ids can be listed again later with
 * `db.identities.find({ 'accessBaseline.backfilledAt': { $exists: true } }, { tenantId: 1 })`.
 */
import type { Db } from 'mongodb';
import { Mongoose } from 'mongoose';
import { IdentitySchema, type Identity } from '../src/modules/identity/schemas/identity.schema';
import { DEFAULT_TENANT } from '../src/modules/identity/identity.constants';
import { policyProfileOf } from '../src/modules/identity/policy-profile';
import { toAccessBaseline, type AccessBaseline } from '../src/shared/utils/access-baseline';

const IDENTITIES = 'identities';
const RECONCILIATION_CONFIGS = 'reconciliation_configs';
/** The names Entra ID goes by in provisioning entries (getSystemType 'entra'). */
const ENTRA = /^entra(-?id)?$/i;

/**
 * A model only to read raw documents as the API reads them (hydrate, toObject): never connected,
 * and it creates no collection and builds no index.
 */
function identityReader() {
  const mongoose = new Mongoose();
  mongoose.set('autoCreate', false);
  mongoose.set('autoIndex', false);
  return mongoose.model<Identity>('Identity', IdentitySchema);
}

export async function up(db: Db): Promise<void> {
  const identities = db.collection(IDENTITIES);
  const reader = identityReader();
  /** Each tenant's HR source tags, lower-cased as ReconciliationConfigService gives them. */
  const tagsByTenant = new Map<string, string[]>();
  const hrSourceTagsOf = async (tenantId: string): Promise<string[]> => {
    let tags = tagsByTenant.get(tenantId);
    if (!tags) {
      const config = await db
        .collection(RECONCILIATION_CONFIGS)
        .findOne({ tenantId }, { projection: { hrSourceTags: 1 } });
      tags = ((config?.hrSourceTags as string[] | undefined) ?? []).map((name) =>
        name.trim().toLowerCase(),
      );
      tagsByTenant.set(tenantId, tags);
    }
    return tags;
  };

  let recorded = 0;
  /** The ids of the identities that got a backfilled baseline, per tenant. */
  const backfilled = new Map<string, string[]>();
  const cursor = identities.find({
    deletedAt: null,
    accessBaseline: { $exists: false },
    provisioning: { $elemMatch: { targetSystem: ENTRA, status: 'SYNCED' } },
  });
  for await (const raw of cursor) {
    const plain = reader.hydrate(raw).toObject() as Identity;
    const tenantId = plain.tenantId || DEFAULT_TENANT;
    const now = new Date();
    const baseline: AccessBaseline = {
      attributes: toAccessBaseline(policyProfileOf(plain, await hrSourceTagsOf(tenantId))),
      recordedAt: now,
      recordedBy: 'provisioning',
      backfilledAt: now,
    };
    const result = await identities.updateOne(
      { _id: raw._id, accessBaseline: { $exists: false } },
      { $set: { accessBaseline: baseline } },
    );
    if (result.modifiedCount === 0) continue;
    recorded++;
    backfilled.set(tenantId, [...(backfilled.get(tenantId) ?? []), String(raw._id)]);
  }
  console.log(
    `[migration] identities: ${recorded} with a SYNCED Entra ID entry and no access baseline ` +
      'got their first one, from the profile now',
  );
  if (recorded === 0) return;
  console.log(
    '[migration] Check the Entra ID access of these identities against their current profile ' +
      '(docs/DEPLOYMENT.md, item 23): HR changes made before this migration are in the baseline, ' +
      'so the mover will not remove the access they ended',
  );
  for (const [tenantId, ids] of [...backfilled].sort(([a], [b]) => a.localeCompare(b))) {
    console.log(`[migration] tenant ${tenantId}: ${ids.join(', ')}`);
  }
}

/**
 * Leaves the baselines: one `up` recorded cannot be told from one a provisioning or a mover run
 * recorded or advanced since, and removing it would make the HR-sync mover skip the identity again.
 */
export async function down(): Promise<void> {}
