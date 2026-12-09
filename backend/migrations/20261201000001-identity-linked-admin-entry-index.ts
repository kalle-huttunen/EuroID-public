/**
 * Migration: the partial index `identities { tenantId, linkedAdminAccounts.identityId }` over the
 * documents that have a linkedAdminAccounts entry.
 *
 * Inbound SCIM refuses a write to an identity some person's linkedAdminAccounts entry names
 * (backend/src/modules/identity/linked-admin-identities.ts isNamedAsLinkedAdmin): one query per
 * SCIM PATCH, PUT and DELETE, in the tenant. Without this index it scanned the tenant's
 * identities. Mongoose builds it at start too; built here first, the start finds it in place.
 * The key and options are the schema's (linked-admin-entry-index.ts), so Mongoose takes it as its
 * own.
 *
 * No document changes. Rerunning it is safe.
 */
import { Db } from 'mongodb';

const COLLECTION = 'identities';
/** Must match LINKED_ADMIN_ENTRY_INDEX, _KEY and _OPTIONS in linked-admin-entry-index.ts. */
const NAME = 'tenantId_1_linkedAdminAccounts.identityId_1';
const KEY = { tenantId: 1, 'linkedAdminAccounts.identityId': 1 } as const;
const OPTIONS = {
  name: NAME,
  partialFilterExpression: { 'linkedAdminAccounts.identityId': { $exists: true } },
};

export async function up(db: Db): Promise<void> {
  // createIndex creates the collection when it is missing and is a no-op for an identical index
  await db.collection(COLLECTION).createIndex(KEY, OPTIONS);
}

/** Drops the index (the SCIM check then scans the tenant's identities). */
export async function down(db: Db): Promise<void> {
  const exists = await db.listCollections({ name: COLLECTION }, { nameOnly: true }).hasNext();
  if (!exists) return;
  const names = (await db.collection(COLLECTION).indexes()).map((i) => i.name);
  if (names.includes(NAME)) await db.collection(COLLECTION).dropIndex(NAME);
}
