import { closeTestDb, testDbName, testDbUri } from '@testing/test-db';
import { MongoClient } from 'mongodb';
import mongoose from 'mongoose';
import { TransactionLog, TransactionLogSchema } from './schemas/transaction-log.schema';
import { up, down } from '../../../migrations/20261209000000-transaction-log-tenant-unique-index';

const GLOBAL_INDEX = 'transactionId_1';
const TENANT_INDEX = 'tenantId_1_transactionId_1';

function txDoc(tenantId: string, transactionId: string) {
  return {
    tenantId,
    transactionId,
    workflowId: `wf-${tenantId}-${transactionId}`,
    phase: 'PREPARING' as const,
    operation: 'CREATE',
    startedAt: new Date(),
    initiatedBy: 'ops@example.com',
    participants: [],
  };
}

describe('transaction_logs transactionId uniqueness (P4-15)', () => {
  afterAll(async () => {
    await closeTestDb();
  });

  describe('schema', () => {
    let connection: mongoose.Connection;
    let TxModel: mongoose.Model<unknown>;

    beforeAll(async () => {
      connection = await mongoose
        .createConnection(testDbUri('tx-schema'), { autoIndex: false })
        .asPromise();
      TxModel = connection.model(
        TransactionLog.name,
        TransactionLogSchema,
      ) as mongoose.Model<unknown>;
      await TxModel.createIndexes();
    });

    afterAll(async () => {
      await connection?.close();
    });

    it('builds the per-tenant unique index and no global unique one', async () => {
      const indexes = await TxModel.collection.indexes();

      expect(indexes.find((i) => i.name === TENANT_INDEX)).toMatchObject({
        key: { tenantId: 1, transactionId: 1 },
        unique: true,
      });
      expect(indexes.find((i) => i.name === GLOBAL_INDEX)).toBeUndefined();
    });

    it('lets two tenants record the same transactionId while rejecting duplicates in one tenant', async () => {
      await TxModel.create(txDoc('tenant-a', 'tx-shared'));
      await expect(TxModel.create(txDoc('tenant-b', 'tx-shared'))).resolves.toBeDefined();
      await expect(TxModel.create(txDoc('tenant-a', 'tx-shared'))).rejects.toMatchObject({
        code: 11000,
      });
    });
  });

  describe('migration', () => {
    let client: MongoClient;

    beforeAll(async () => {
      client = await MongoClient.connect(testDbUri());
    });

    afterAll(async () => {
      await client?.close();
    });

    it('drops global transactionId_1, builds tenantId_1_transactionId_1, and is idempotent', async () => {
      const db = client.db(testDbName('tx-migration'));
      const logs = db.collection('transaction_logs');
      await logs.createIndex({ transactionId: 1 }, { name: GLOBAL_INDEX, unique: true });
      await logs.insertOne(txDoc('tenant-a', 'tx-shared'));
      await expect(logs.insertOne(txDoc('tenant-b', 'tx-shared'))).rejects.toMatchObject({
        code: 11000,
      });

      await up(db);
      await up(db);

      const names = (await logs.indexes()).map((i) => i.name);
      expect(names).not.toContain(GLOBAL_INDEX);
      expect(names).toContain(TENANT_INDEX);
      await expect(logs.insertOne(txDoc('tenant-b', 'tx-shared'))).resolves.toBeDefined();
      await expect(logs.insertOne(txDoc('tenant-a', 'tx-shared'))).rejects.toMatchObject({
        code: 11000,
      });
    });

    it('creates the compound index when absent and skips safely on empty deployment', async () => {
      await expect(up(client.db(testDbName('tx-migration-empty')))).resolves.toBeUndefined();
      const db = client.db(testDbName('tx-migration-create'));
      const logs = db.collection('transaction_logs');
      await logs.createIndex({ transactionId: 1 }, { name: GLOBAL_INDEX, unique: true });

      await up(db);

      const index = (await logs.indexes()).find((i) => i.name === TENANT_INDEX);
      expect(index).toMatchObject({ key: { tenantId: 1, transactionId: 1 }, unique: true });
      await down(db);
      expect((await logs.indexes()).find((i) => i.name === GLOBAL_INDEX)).toMatchObject({
        unique: true,
      });
    });
  });
});
