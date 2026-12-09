/**
 * Identities of a tenant whose access baseline migration 20261129000000 backfilled
 * (`accessBaseline.backfilledAt`), read through a partial index.
 *
 * The check of a backfilled baseline lists them in `_id` order, and the HR movers tab counts
 * them. The index holds only the documents that still carry the marker, so it shrinks as
 * baselines are verified (IdentityOnionService.markAccessBaselineVerified removes the marker).
 */

/** Name of the index (identity.schema.ts, migration 20261130000000). */
export const BACKFILLED_BASELINE_INDEX = 'tenantId_1__id_1_backfilled_baseline';

/** The index key and options; the schema and the migration both use these. */
export const BACKFILLED_BASELINE_INDEX_KEY = { tenantId: 1, _id: 1 } as const;
export const BACKFILLED_BASELINE_INDEX_OPTIONS = {
  name: BACKFILLED_BASELINE_INDEX,
  partialFilterExpression: { 'accessBaseline.backfilledAt': { $exists: true } },
};
