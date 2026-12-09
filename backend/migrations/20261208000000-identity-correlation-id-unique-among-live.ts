/**
 * Migration: per-tenant unique index on identities.profile.correlationId among live identities.
 *
 * The earlier index (20261121000000) included soft-deleted identities too, so rehires and
 * subsequent HR records carrying the hashed national ID of a soft-deleted or merged-away
 * identity failed with E11000 duplicate key errors.
 *
 * This migration unsets profile.correlationId on any existing merged-away soft-deleted documents
 * (those whose email matches the released-email marker), replaces the index with a partial index
 * scoped to `deletedAt: null` (matching identity.schema.ts), and checks for live duplicates before
 * creating the index. Rerunning it is safe.
 */
import { Db } from 'mongodb';

const COLLECTION = 'identities';
const INDEX_NAME = 'tenantId_1_profile.correlationId_1';
const KEY = { tenantId: 1, 'profile.correlationId': 1 } as const;
const LIVE_PARTIAL_FILTER = { deletedAt: null, 'profile.correlationId': { $type: 'string' } };
const LEGACY_PARTIAL_FILTER = { 'profile.correlationId': { $type: 'string' } };
const RELEASED_EMAIL_PATTERN = /^merged-[0-9a-f]+@released\.invalid$/;

interface DuplicateKey {
  _id: { tenantId: string; correlationId: string };
  count: number;
}

async function currentIndex(db: Db): Promise<Record<string, unknown> | undefined> {
  const exists = await db.listCollections({ name: COLLECTION }, { nameOnly: true }).hasNext();
  if (!exists) return undefined;
  return (await db.collection(COLLECTION).indexes()).find((i) => i.name === INDEX_NAME);
}

function hasDeletedAtFilter(index: Record<string, unknown> | undefined): boolean {
  const filter = index?.partialFilterExpression as Record<string, unknown> | undefined;
  return Boolean(filter && 'deletedAt' in filter && filter.deletedAt === null);
}

export async function up(db: Db): Promise<void> {
  const identities = db.collection(COLLECTION);
  const collectionExists = await db
    .listCollections({ name: COLLECTION }, { nameOnly: true })
    .hasNext();

  if (collectionExists) {
    const unsetResult = await identities.updateMany(
      {
        deletedAt: { $ne: null },
        'profile.email': RELEASED_EMAIL_PATTERN,
        'profile.correlationId': { $exists: true },
      },
      { $unset: { 'profile.correlationId': 1 } },
    );
    if (unsetResult.modifiedCount > 0) {
      console.log(
        `[migration] identities: unset profile.correlationId on ${unsetResult.modifiedCount} merged-away record(s)`,
      );
    }
  }

  const index = await currentIndex(db);
  if (hasDeletedAtFilter(index)) return;

  const duplicates = await identities
    .aggregate<DuplicateKey>([
      { $match: LIVE_PARTIAL_FILTER },
      {
        $group: {
          _id: { tenantId: '$tenantId', correlationId: '$profile.correlationId' },
          count: { $sum: 1 },
        },
      },
      { $match: { count: { $gt: 1 } } },
      { $sort: { '_id.tenantId': 1, '_id.correlationId': 1 } },
    ])
    .toArray();

  if (duplicates.length > 0) {
    const keys = duplicates.map(
      (d) =>
        `  tenantId=${d._id.tenantId} correlationId=${d._id.correlationId} (${d.count} identities)`,
    );
    throw new Error(
      `Cannot create unique index ${INDEX_NAME}: ${duplicates.length} live ` +
        `(tenantId, profile.correlationId) pair(s) are shared by more than one live identity. ` +
        `Merge or correct these identities, then rerun the migration:\n` +
        keys.join('\n'),
    );
  }

  if (index) await identities.dropIndex(INDEX_NAME);
  await identities.createIndex(KEY, {
    name: INDEX_NAME,
    unique: true,
    partialFilterExpression: LIVE_PARTIAL_FILTER,
  });
}

export async function down(db: Db): Promise<void> {
  const index = await currentIndex(db);
  if (index && !hasDeletedAtFilter(index)) return;

  const identities = db.collection(COLLECTION);
  const shared = await identities
    .aggregate<DuplicateKey>([
      { $match: LEGACY_PARTIAL_FILTER },
      {
        $group: {
          _id: { tenantId: '$tenantId', correlationId: '$profile.correlationId' },
          count: { $sum: 1 },
        },
      },
      { $match: { count: { $gt: 1 } } },
    ])
    .toArray();

  if (shared.length > 0) {
    throw new Error(
      `Cannot restore pre-2026-12-08 index ${INDEX_NAME}: ${shared.length} correlationId(s) ` +
        'are shared across identities (soft-deleted included). No index was changed.',
    );
  }

  if (index) await identities.dropIndex(INDEX_NAME);
  await identities.createIndex(KEY, {
    name: INDEX_NAME,
    unique: true,
    partialFilterExpression: LEGACY_PARTIAL_FILTER,
  });
}
