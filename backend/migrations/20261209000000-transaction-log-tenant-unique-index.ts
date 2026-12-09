/**
 * Migration: transaction_logs.transactionId is unique per tenant only.
 *
 * The schema declared `transactionId` unique on its own, causing E11000 collisions when two
 * tenants shared a transactionId. Creates the compound `{ tenantId: 1, transactionId: 1 }`
 * unique index first and drops the global `transactionId_1` index if present. Safe to rerun.
 */
import { Db } from 'mongodb';

const COLLECTION = 'transaction_logs';
const GLOBAL_INDEX_NAME = 'transactionId_1';
/** Must match TransactionLogSchema.index({ tenantId: 1, transactionId: 1 }, { unique: true }). */
const TENANT_INDEX_NAME = 'tenantId_1_transactionId_1';

async function indexNames(db: Db): Promise<string[]> {
  const exists = await db.listCollections({ name: COLLECTION }, { nameOnly: true }).hasNext();
  if (!exists) return [];
  return (await db.collection(COLLECTION).indexes()).map((i) => i.name ?? '');
}

export async function up(db: Db): Promise<void> {
  const logs = db.collection(COLLECTION);
  const names = await indexNames(db);

  if (!names.includes(TENANT_INDEX_NAME)) {
    await logs.createIndex(
      { tenantId: 1, transactionId: 1 },
      { name: TENANT_INDEX_NAME, unique: true },
    );
  }
  if (names.includes(GLOBAL_INDEX_NAME)) {
    await logs.dropIndex(GLOBAL_INDEX_NAME);
  }
}

export async function down(db: Db): Promise<void> {
  await db
    .collection(COLLECTION)
    .createIndex({ transactionId: 1 }, { name: GLOBAL_INDEX_NAME, unique: true });
}
