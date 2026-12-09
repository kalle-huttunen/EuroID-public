/**
 * The unique keys a tenant data move (migrate-tenant-data.ts) would break: a document stored
 * without a tenant cannot take the target tenant's id when a unique index that includes tenantId
 * already holds its key there.
 */

interface IndexInfo {
  name?: string;
  key: Record<string, unknown>;
  unique?: boolean;
  partialFilterExpression?: Record<string, unknown>;
}

export interface MigrationCollection {
  countDocuments: (filter: object) => Promise<number>;
  updateMany: (filter: object, update: object) => Promise<{ modifiedCount: number }>;
  indexes: () => Promise<IndexInfo[]>;
  find: (
    filter: object,
    options: { projection: object; sort: object },
  ) => AsyncIterable<Record<string, unknown>>;
  findOne: (filter: object, options: { projection: object }) => Promise<unknown>;
}

/** A document the migration leaves without a tenant, because moving it would break a unique key. */
export interface LeftDocument {
  collection: string;
  /** The document's `_id`, as a string. */
  documentId: string;
  /** The unique index that includes tenantId whose key the document would take. */
  index: string;
  /** That key in the target tenant: tenantId and the document's values of the other fields. */
  key: Record<string, unknown>;
  reason: string;
}

const TARGET_HOLDS_KEY = 'the target tenant already holds a document with this unique key';
const MOVED_HOLDS_KEY = 'another document moved in this run takes this unique key';

function valueAt(doc: Record<string, unknown>, path: string): unknown {
  let value: unknown = doc;
  for (const part of path.split('.')) {
    if (value === null || typeof value !== 'object') return undefined;
    value = (value as Record<string, unknown>)[part];
  }
  return value;
}

/**
 * The unassigned documents that cannot move: per unique index of the collection that includes
 * tenantId (read from the database, so every such collection is covered), each document whose
 * key the target tenant already holds, or that an earlier document of this run takes. A missing
 * key field counts as null, as the index stores it. The rest of the collection can move.
 */
export async function keyClashes(
  coll: MigrationCollection,
  collection: string,
  unassigned: object,
  targetTenantId: string,
): Promise<Array<{ id: unknown; report: LeftDocument }>> {
  const indexes = (await coll.indexes()).filter(
    (ix) => ix.unique && Object.prototype.hasOwnProperty.call(ix.key, 'tenantId'),
  );
  if (indexes.length === 0) return [];
  const targetHasDocuments =
    (await coll.findOne({ tenantId: targetTenantId }, { projection: { _id: 1 } })) !== null;
  const left = new Map<string, { id: unknown; report: LeftDocument }>();
  for (const ix of indexes) {
    const fields = Object.keys(ix.key).filter((f) => f !== 'tenantId');
    // The moved document's tenantId is the target's, so only the other conditions decide
    const { tenantId: _tenantCondition, ...partial } = ix.partialFilterExpression ?? {};
    const projection = Object.fromEntries(fields.map((f) => [f, 1]));
    const taken = new Set<string>();
    for await (const doc of coll.find(
      { $and: [unassigned, partial] },
      { projection, sort: { _id: 1 } },
    )) {
      const documentId = String(doc._id);
      if (left.has(documentId)) continue;
      const values = fields.map((f) => valueAt(doc, f) ?? null);
      const key = {
        tenantId: targetTenantId,
        ...Object.fromEntries(fields.map((f, i) => [f, values[i]])),
      };
      let reason: string | undefined;
      if (
        targetHasDocuments &&
        (await coll.findOne({ $and: [partial, key] }, { projection: { _id: 1 } }))
      ) {
        reason = TARGET_HOLDS_KEY;
      } else if (taken.has(JSON.stringify(values))) {
        reason = MOVED_HOLDS_KEY;
      } else {
        taken.add(JSON.stringify(values));
      }
      if (reason) {
        const index = ix.name ?? Object.keys(ix.key).join('_');
        left.set(documentId, {
          id: doc._id,
          report: { collection, documentId, index, key, reason },
        });
      }
    }
  }
  return [...left.values()];
}
