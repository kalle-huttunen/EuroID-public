import { closeTestDb, testDbName, testDbUri } from '@testing/test-db';
import { MongoClient } from 'mongodb';
import mongoose from 'mongoose';
import { Identity, IdentitySchema } from './schemas/identity.schema';
import {
  up,
  down,
} from '../../../migrations/20261208000000-identity-correlation-id-unique-among-live';

const INDEX_NAME = 'tenantId_1_profile.correlationId_1';
const DELETED_AT = new Date('2026-06-01T10:00:00Z');

function identity(
  tenantId: string,
  email: string,
  correlationId?: string,
  deletedAt?: Date | null,
) {
  return {
    tenantId,
    profile: {
      firstName: 'Test',
      lastName: 'User',
      email,
      ...(correlationId !== undefined ? { correlationId } : {}),
    },
    ...(deletedAt !== undefined ? { deletedAt } : {}),
  };
}

describe('migration 20261208000000: profile.correlationId unique among live identities', () => {
  let client: MongoClient;

  beforeAll(async () => {
    client = await MongoClient.connect(testDbUri());
  });

  afterAll(async () => {
    await client?.close();
    await closeTestDb();
  });

  async function databaseWithOldIndex(name: string) {
    const db = client.db(testDbName(name));
    await db
      .collection('identities')
      .insertMany([
        identity(
          'tenant-a',
          'merged-64b7f0c2a1b2c3d4e5f60718@released.invalid',
          'hash-merged',
          DELETED_AT,
        ),
        identity('tenant-a', 'former@example.com', 'hash-former', DELETED_AT),
        identity('tenant-a', 'live@example.com', 'hash-live'),
      ]);
    await db.collection('identities').createIndex(
      { tenantId: 1, 'profile.correlationId': 1 },
      {
        name: INDEX_NAME,
        unique: true,
        partialFilterExpression: { 'profile.correlationId': { $type: 'string' } },
      },
    );
    return db;
  }

  it('replaces the old index, unsets correlationId only on merged-away records, and is safe to rerun', async () => {
    const db = await databaseWithOldIndex('migration-corr-old');
    const identities = db.collection('identities');

    await expect(
      identities.insertOne(identity('tenant-a', 'rehire@example.com', 'hash-former')),
    ).rejects.toMatchObject({ code: 11000 });

    await up(db);
    await up(db);

    const index = (await identities.indexes()).find((i) => i.name === INDEX_NAME);
    expect(index).toMatchObject({
      unique: true,
      partialFilterExpression: { deletedAt: null, 'profile.correlationId': { $type: 'string' } },
    });

    const merged = await identities.findOne({
      'profile.email': 'merged-64b7f0c2a1b2c3d4e5f60718@released.invalid',
    });
    expect(merged?.profile.correlationId).toBeUndefined();

    const former = await identities.findOne({ 'profile.email': 'former@example.com' });
    expect(former?.profile.correlationId).toBe('hash-former');

    await expect(
      identities.insertOne(identity('tenant-a', 'rehire@example.com', 'hash-former')),
    ).resolves.toBeDefined();
    await expect(
      identities.insertOne(identity('tenant-a', 'dup@example.com', 'hash-live', null)),
    ).rejects.toMatchObject({ code: 11000 });
  });

  it('creates the index on a database without one and accepts the index Mongoose built', async () => {
    const db = client.db(testDbName('migration-corr-empty'));
    await up(db);
    const created = (await db.collection('identities').indexes()).find(
      (i) => i.name === INDEX_NAME,
    );
    expect(created).toMatchObject({
      partialFilterExpression: { deletedAt: null, 'profile.correlationId': { $type: 'string' } },
    });

    const connection = await mongoose
      .createConnection(testDbUri('migration-corr-autoindex'), { autoIndex: false })
      .asPromise();
    try {
      await connection.model(Identity.name, IdentitySchema).createIndexes();
      await expect(up(client.db(testDbName('migration-corr-autoindex')))).resolves.toBeUndefined();
    } finally {
      await connection.close();
    }
  });

  it('fails without changing data if a fresh database has duplicate live correlationIds', async () => {
    const db = client.db(testDbName('migration-corr-dups'));
    await db
      .collection('identities')
      .insertMany([
        identity('tenant-a', 'one@example.com', 'hash-dup'),
        identity('tenant-a', 'two@example.com', 'hash-dup'),
      ]);

    await expect(up(db)).rejects.toThrow(/tenantId=tenant-a correlationId=hash-dup/);
    const indexNames = (await db.collection('identities').indexes()).map((i) => i.name);
    expect(indexNames).not.toContain(INDEX_NAME);
  });

  it('goes back to the pre-2026-12-08 index when no deleted identity shares correlationId with another', async () => {
    const db = await databaseWithOldIndex('migration-corr-down');
    await up(db);

    await down(db);

    const index = (await db.collection('identities').indexes()).find((i) => i.name === INDEX_NAME);
    expect(index).toMatchObject({
      unique: true,
      partialFilterExpression: { 'profile.correlationId': { $type: 'string' } },
    });
  });

  it('refuses down when a live identity shares a correlationId with a deleted one', async () => {
    const db = await databaseWithOldIndex('migration-corr-down-shared');
    await up(db);
    await db
      .collection('identities')
      .insertOne(identity('tenant-a', 'rehire@example.com', 'hash-former'));

    await expect(down(db)).rejects.toThrow(/Cannot restore/);
    const index = (await db.collection('identities').indexes()).find((i) => i.name === INDEX_NAME);
    expect(index).toMatchObject({
      partialFilterExpression: { deletedAt: null, 'profile.correlationId': { $type: 'string' } },
    });
  });
});
