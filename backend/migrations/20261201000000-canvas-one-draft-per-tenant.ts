/**
 * Migration: canvasblueprints holds one canvas per tenant and version.
 *
 * The Design studio canvas is the tenant's single draft (`version: 'draft'`), read with
 * findOne. Its first save upserts it, and two first saves at the same moment both inserted one,
 * so a tenant could have two drafts and a load showed either. The `{ tenantId, version }` index
 * is now unique (blueprint.schema.ts), and the second first save answers 409.
 *
 * A unique index cannot be built over duplicates. Duplicates are set aside, never deleted: of
 * each tenant's canvases of one version the one with the highest canvasRevision stays (a canvas
 * from before revisions counts as 0), then the one changed last (`updatedAt`, then the newest
 * `_id`). Every other one keeps its content under `version: '<version>-duplicate-<_id>'`,
 * which nothing loads, so an admin can compare it with the kept canvas and copy back what is
 * missing. Then the index is built. Rerunning it is safe.
 */
import { Db, ObjectId } from 'mongodb';

const COLLECTION = 'canvasblueprints';
/** Must match CanvasBlueprintSchema.index({ tenantId: 1, version: 1 }, { unique: true }). */
const INDEX_NAME = 'tenantId_1_version_1';
const KEY = { tenantId: 1, version: 1 };

async function currentIndex(db: Db): Promise<Record<string, unknown> | undefined | null> {
  const exists = await db.listCollections({ name: COLLECTION }, { nameOnly: true }).hasNext();
  if (!exists) return null;
  return (await db.collection(COLLECTION).indexes()).find((i) => i.name === INDEX_NAME);
}

/** Moves every canvas but the kept one of each tenant and version to a version nothing loads. */
async function setAsideDuplicates(db: Db): Promise<number> {
  const canvases = db.collection(COLLECTION);
  const groups = canvases.aggregate<{ docs: Array<{ _id: ObjectId; version: string }> }>(
    [
      { $addFields: { _revision: { $ifNull: ['$canvasRevision', 0] } } },
      { $sort: { _revision: -1, updatedAt: -1, _id: -1 } },
      {
        $group: {
          _id: { tenantId: '$tenantId', version: '$version' },
          docs: { $push: { _id: '$_id', version: '$version' } },
          count: { $sum: 1 },
        },
      },
      { $match: { count: { $gt: 1 } } },
    ],
    { allowDiskUse: true },
  );
  let setAside = 0;
  for await (const group of groups) {
    for (const doc of group.docs.slice(1)) {
      await canvases.updateOne(
        { _id: doc._id },
        { $set: { version: `${doc.version}-duplicate-${String(doc._id)}` } },
      );
      setAside += 1;
    }
  }
  return setAside;
}

export async function up(db: Db): Promise<void> {
  const index = await currentIndex(db);
  if (index === null || index?.unique) return;
  const setAside = await setAsideDuplicates(db);
  if (setAside > 0) {
    console.log(
      `[migration] set ${setAside} duplicate canvas(es) aside under version '<version>-duplicate-<_id>'`,
    );
  }
  const canvases = db.collection(COLLECTION);
  if (index) await canvases.dropIndex(INDEX_NAME);
  await canvases.createIndex(KEY, { name: INDEX_NAME, unique: true });
}

/**
 * Drops the unique index. The canvases set aside keep their `-duplicate-` version: which of them
 * a load would have shown before is not known, so none is put back.
 */
export async function down(db: Db): Promise<void> {
  const index = await currentIndex(db);
  if (!index) return;
  await db.collection(COLLECTION).dropIndex(INDEX_NAME);
}
