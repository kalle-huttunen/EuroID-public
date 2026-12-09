/**
 * Migration 20261201000000: canvasblueprints keeps one canvas per tenant and version. Two first
 * saves of a canvas at the same moment both upserted a draft, and a load showed either. The
 * migration sets every duplicate aside (never deletes one) and makes the index unique.
 */
import { MongoClient, ObjectId } from 'mongodb';
import { closeTestDb, testDbName, testDbUri } from '@testing/test-db';
import { up, down } from '../../../migrations/20261201000000-canvas-one-draft-per-tenant';

const INDEX = 'tenantId_1_version_1';

describe('Migration: one draft canvas per tenant (MongoDB)', () => {
  let client: MongoClient;

  beforeAll(async () => {
    client = await MongoClient.connect(testDbUri());
  });

  afterAll(async () => {
    await client?.close();
    await closeTestDb();
  });

  const canvas = (
    n: number,
    tenantId: string,
    nodeId: string,
    canvasRevision: number | undefined,
    updatedAt: string,
  ) => ({
    _id: new ObjectId(n.toString(16).padStart(24, '0')),
    tenantId,
    version: 'draft',
    nodes: [{ id: nodeId }],
    ...(canvasRevision !== undefined && { canvasRevision }),
    updatedAt: new Date(updatedAt),
  });

  /** The previous schema's indexes, with the duplicates two first saves at once made. */
  async function legacyCollection(label: string) {
    const canvases = client.db(testDbName(label)).collection('canvasblueprints');
    await canvases.createIndex({ tenantId: 1 }, { name: 'tenantId_1' });
    await canvases.insertMany([
      // Two first saves at once, then one more save of Ada's: revision 2 stays
      canvas(1, 'a', 'ada', 2, '2026-11-01T10:00:00Z'),
      canvas(2, 'a', 'bob', 1, '2026-11-01T10:00:00Z'),
      // Same revision: the one changed last stays
      canvas(3, 'b', 'early', 1, '2026-11-01T10:00:00Z'),
      canvas(4, 'b', 'late', 1, '2026-11-02T10:00:00Z'),
      // From before revisions (none stored) against revision 1: revision 1 stays
      canvas(5, 'c', 'old', undefined, '2026-11-05T10:00:00Z'),
      canvas(6, 'c', 'new', 1, '2026-11-01T10:00:00Z'),
      // One canvas: kept as it is
      canvas(7, 'd', 'only', 3, '2026-11-01T10:00:00Z'),
    ]);
    return canvases;
  }

  it('keeps one draft per tenant, sets the others aside with their content, and makes the index unique', async () => {
    const canvases = await legacyCollection('legacy');

    await up(client.db(testDbName('legacy')));
    await up(client.db(testDbName('legacy')));

    const drafts = await canvases.find({ version: 'draft' }, { sort: { tenantId: 1 } }).toArray();
    expect(drafts.map((c) => [c.tenantId, c.nodes[0].id])).toEqual([
      ['a', 'ada'],
      ['b', 'late'],
      ['c', 'new'],
      ['d', 'only'],
    ]);
    const asideIds = ['2', '3', '5'].map((n) => new ObjectId(n.padStart(24, '0')));
    const aside = await canvases.find({ _id: { $in: asideIds } }, { sort: { _id: 1 } }).toArray();
    expect(aside.map((c) => [c.nodes[0].id, c.version])).toEqual([
      ['bob', `draft-duplicate-${asideIds[0]}`],
      ['early', `draft-duplicate-${asideIds[1]}`],
      ['old', `draft-duplicate-${asideIds[2]}`],
    ]);
    expect((await canvases.indexes()).find((i) => i.name === INDEX)).toMatchObject({
      unique: true,
    });
    await expect(
      canvases.insertOne(canvas(8, 'a', 'third', 0, '2026-11-03T10:00:00Z')),
    ).rejects.toMatchObject({ code: 11000 });
  });

  it('does nothing harmful on a deployment without the collection', async () => {
    await expect(up(client.db(testDbName('empty')))).resolves.toBeUndefined();
  });

  it('down drops the unique index and leaves the canvases set aside where they are', async () => {
    const canvases = await legacyCollection('down');
    await up(client.db(testDbName('down')));

    await down(client.db(testDbName('down')));
    await down(client.db(testDbName('down')));

    expect((await canvases.indexes()).find((i) => i.name === INDEX)).toBeUndefined();
    expect(await canvases.countDocuments({ version: 'draft' })).toBe(4);
    expect(await canvases.countDocuments({ version: /^draft-duplicate-/ })).toBe(3);
  });
});
