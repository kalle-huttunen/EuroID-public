/**
 * Migration: the partial index `identities { tenantId, _id }` over the documents that carry
 * `accessBaseline.backfilledAt`.
 *
 * The check of a backfilled access baseline lists a tenant's identities whose baseline migration
 * 20261129000000 backfilled, in `_id` order, and the HR movers tab counts them
 * (backend/src/modules/identity/identity-backfilled-baseline.ts). The index holds only those
 * documents and shrinks as their baselines are verified. Mongoose builds it at start too; built
 * here first, the start finds it in place. The key and options are the schema's
 * (identity.schema.ts), so Mongoose takes it as its own.
 *
 * No document changes. Rerunning it is safe.
 */
import { Db } from 'mongodb';

const COLLECTION = 'identities';
/** Must match BACKFILLED_BASELINE_INDEX, _KEY and _OPTIONS in identity-backfilled-baseline.ts. */
const NAME = 'tenantId_1__id_1_backfilled_baseline';
const KEY = { tenantId: 1, _id: 1 } as const;
const OPTIONS = {
  name: NAME,
  partialFilterExpression: { 'accessBaseline.backfilledAt': { $exists: true } },
};

export async function up(db: Db): Promise<void> {
  // createIndex creates the collection when it is missing and is a no-op for an identical index
  await db.collection(COLLECTION).createIndex(KEY, OPTIONS);
}

/** Drops the index (the check's listing then reads the tenant's identities by `tenantId`). */
export async function down(db: Db): Promise<void> {
  const exists = await db.listCollections({ name: COLLECTION }, { nameOnly: true }).hasNext();
  if (!exists) return;
  const names = (await db.collection(COLLECTION).indexes()).map((i) => i.name);
  if (names.includes(NAME)) await db.collection(COLLECTION).dropIndex(NAME);
}
