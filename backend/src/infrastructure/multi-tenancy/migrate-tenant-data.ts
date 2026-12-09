/**
 * POST /tenants/migrate: assigns a tenant to documents stored without one (before multi-tenancy).
 * See TenantService.migrateDatabase for the checks around it.
 */
import type { Schema } from 'mongoose';
import { tenantPlugin } from './tenant.plugin';
import { keyClashes, type LeftDocument, type MigrationCollection } from './tenant-key-clashes';

/**
 * Collections named before the list was derived from the models (some, like `users` and
 * `blueprintnodes`, have no model now and may hold legacy data). Kept so a legacy database is
 * still migrated in full.
 */
const LEGACY_TENANT_DATA_COLLECTIONS = [
  'identities',
  'users',
  'policies',
  'blueprintnodes',
  'canvasblueprints',
  'connector_configs',
  'entitlement_catalog',
  'role_bundles',
  'dead_letter',
  'drift_records',
  'anomalies',
  'policy_suggestions',
  'review_campaigns',
  'review_items',
  'scim_tokens',
  'user_events',
  'transaction_logs',
];

/** Per-tenant hash chains and what anchors them: a document never changes tenant there. */
const NEVER_MOVED = new Set(['audit_events', 'audit_chain_heads', 'audit_roots']);

interface RegisteredModel {
  schema: Schema;
  collection: { collectionName: string };
}

/** Whether a model's schema carries the tenant plugin (registered globally, tenant.module.ts). */
function carriesTenantPlugin(schema: Schema): boolean {
  if (schema.get('skipTenantPlugin')) return false;
  return (
    (schema as Schema & { plugins?: Array<{ fn: unknown }> }).plugins?.some(
      (p) => p.fn === tenantPlugin,
    ) ?? false
  );
}

/**
 * The collections a migration looks at: every registered model whose schema carries the tenant
 * plugin (so a new tenant collection is never missed), plus the legacy names above, minus the
 * audit chain collections. The tenants and admin_users schemas opt out of the plugin. Only the
 * models of the calling process are known; the API boots AppModule, which reaches every module
 * that registers a model (ArchivalRecord too, through ActivitiesModule).
 * migrate-tenant-data.coverage.spec.ts fails when a tenant schema is registered only where
 * AppModule does not reach and its collection is not named above.
 */
export function tenantDataCollections(models: Record<string, RegisteredModel>): string[] {
  const derived = Object.values(models)
    .filter((m) => carriesTenantPlugin(m.schema))
    .map((m) => m.collection.collectionName);
  return [...new Set([...LEGACY_TENANT_DATA_COLLECTIONS, ...derived])]
    .filter((name) => !NEVER_MOVED.has(name))
    .sort();
}

interface MigrationDb {
  collection: (name: string) => MigrationCollection;
}

/**
 * The driver database behind the Mongoose connection: the migration works on documents no tenant
 * owns, so it goes around the tenant plugin. Throws while the connection has none.
 */
export function migrationDbOf(connection: { db?: unknown }): MigrationDb {
  if (!connection.db) {
    throw new Error('Database connection not available');
  }
  return connection.db as MigrationDb;
}

export interface TenantDataMigrationResult {
  dryRun: boolean;
  targetTenantId: string;
  /** Per collection: the documents it would move (dry run) or moved. */
  collections: Record<string, number>;
  /** The documents left where they are (dry run: that it would leave), with the key that clashes. */
  left: LeftDocument[];
  /** left.length: anything but 0 means the move is not complete. */
  leftCount: number;
  /** One sentence: what was moved, and what was left and why. */
  summary: string;
}

function summarize(
  dryRun: boolean,
  targetTenantId: string,
  collections: Record<string, number>,
  left: LeftDocument[],
): string {
  const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;
  const moved = Object.values(collections).reduce((sum, n) => sum + n, 0);
  const touched = Object.values(collections).filter((n) => n > 0).length;
  const done = `${dryRun ? 'Would move' : 'Moved'} ${plural(moved, 'document')} in ${plural(touched, 'collection')}.`;
  if (left.length === 0) return done;
  const perCollection = new Map<string, number>();
  for (const l of left) perCollection.set(l.collection, (perCollection.get(l.collection) ?? 0) + 1);
  const where = [...perCollection].map(([c, n]) => `${c}: ${n}`).join(', ');
  return (
    `${done} ${dryRun ? 'Would leave' : 'Left'} ${plural(left.length, 'document')} without a tenant ` +
    `(${where}): moving them would duplicate a unique key in tenant ${targetTenantId}. ` +
    'Each is listed in left with its key and reason; resolve those and run the move again.'
  );
}

/**
 * Moves (or with dryRun counts) the documents without a tenant: tenantId missing, null or empty,
 * and `default` only when `includeLegacyDefault` (no live tenant has that id). A document whose
 * unique key already exists in the target tenant stays where it is and is listed in `left`; the
 * rest of its collection and the other collections still move. A duplicate key error that the
 * check did not foresee (a write of the same key during the run) is thrown, never swallowed.
 */
export async function migrateTenantData(
  db: MigrationDb,
  collectionNames: readonly string[],
  targetTenantId: string,
  opts: { dryRun: boolean; includeLegacyDefault: boolean },
): Promise<TenantDataMigrationResult> {
  const unassigned: object[] = [
    { tenantId: { $exists: false } },
    { tenantId: null },
    { tenantId: '' },
  ];
  if (opts.includeLegacyDefault) unassigned.push({ tenantId: 'default' });
  const filter = { $or: unassigned };

  const collections: Record<string, number> = {};
  const left: LeftDocument[] = [];
  for (const name of collectionNames) {
    const coll = db.collection(name);
    const candidates = await coll.countDocuments(filter);
    const clashes = candidates === 0 ? [] : await keyClashes(coll, name, filter, targetTenantId);
    left.push(...clashes.map((c) => c.report));
    if (opts.dryRun) {
      collections[name] = candidates - clashes.length;
      continue;
    }
    const movable =
      clashes.length === 0
        ? filter
        : { $and: [filter, { _id: { $nin: clashes.map((c) => c.id) } }] };
    collections[name] = (
      await coll.updateMany(movable, { $set: { tenantId: targetTenantId } })
    ).modifiedCount;
  }
  return {
    dryRun: opts.dryRun,
    targetTenantId,
    collections,
    left,
    leftCount: left.length,
    summary: summarize(opts.dryRun, targetTenantId, collections, left),
  };
}
