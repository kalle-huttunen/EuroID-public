import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

/**
 * scripts/check-tenant-guard.sh fails the commit on a raw MongoDB driver access under
 * backend/src (the tenant plugin never sees it). Each case runs the real script on a copy of the
 * repository layout holding one source file, so a way of writing the access the guard does not
 * catch fails here.
 */
describe('check-tenant-guard.sh', () => {
  const script = path.resolve(__dirname, '../../scripts/check-tenant-guard.sh');
  let repo: string;

  beforeEach(() => {
    repo = fs.mkdtempSync(path.join(os.tmpdir(), 'tenant-guard-spec-'));
    fs.mkdirSync(path.join(repo, 'scripts'));
    fs.copyFileSync(script, path.join(repo, 'scripts', 'check-tenant-guard.sh'));
  });

  afterEach(() => fs.rmSync(repo, { recursive: true, force: true }));

  /** Runs the guard on a repository whose backend/src holds `source` at `file`. */
  const guard = (source: string, file = 'modules/x/x.service.ts') => {
    const target = path.join(repo, 'backend/src', file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, source);
    const run = spawnSync('bash', [path.join(repo, 'scripts', 'check-tenant-guard.sh')], {
      encoding: 'utf8',
    });
    return { status: run.status, out: run.stdout };
  };

  it('passes Model calls, a read of the collection name and unrelated collection properties', () => {
    const source = [
      'await this.model.find({ tenantId });',
      'const name = this.model.collection.name;',
      'const name2 = this.model.collection.collectionName;',
      'await this.model.updateOne({ _id }, { $set: { a: 1 } });',
      "@Schema({ collection: 'tenants', timestamps: true })",
      'const counts = TARGETS.map((t, i) => [t.collection, totals[i]]);',
      "const keys = ['collection'];",
      'const session = await this.identityModel.db.startSession();',
      'const tenant = identityModel.db.models[Tenant.name] ?? identityModel.db.model(Tenant.name);',
    ].join('\n');
    const run = guard(source);
    expect(run.out).not.toContain('x.service.ts:');
    expect(run.status).toBe(0);
  });

  it.each([
    ['a chained db.collection call', "await this.model.db.collection('tenants').findOne({});"],
    ['a collection operation', 'await this.model.collection.updateMany({}, { $set: {} });'],
    ['a chain split over lines', "await this.model.db\n  .collection('tenants')\n  .findOne({});"],
    ['a generic db.collection call', "const c = this.model.db.collection<Doc>('tenants');"],
    [
      'a generic db.collection call with nested type arguments',
      "const c = this.model.db.collection<Record<string, unknown>>('tenants');",
    ],
    ['a generic collection operation', 'await this.model.collection.find<Doc>({});'],
    ['optional chaining before collection', "await this.model.db?.collection('tenants');"],
    ['optional chaining before the operation', 'await this.model?.collection?.deleteMany({});'],
    [
      'a line comment inside the chain',
      "await this.model.db // the raw driver\n  .collection('tenants')\n  .findOne({});",
    ],
    [
      'a block comment inside the chain',
      'await this.model.collection /* raw */ .insertOne({ a: 1 });',
    ],
    ['a bare db.collection call', "const db = this.connection.db; db.collection('tenants');"],
    // The reach for the raw handle itself, whatever follows it (second review round)
    ['a db() call before collection', "await client.db().collection('x').find({});"],
    ['a named db() call before collection', "await client.db('a').collection('x').find({});"],
    ['a non-null assertion on db', "await this.model.db!.collection('x').find({});"],
    ['a non-null assertion on collection', 'await this.model.collection!.find({});'],
    ['bulkWrite', 'await this.model.collection.bulkWrite([]);'],
    ['replaceOne', 'await this.model.collection.replaceOne({}, {});'],
    ['findOneAndDelete', 'await this.model.collection.findOneAndDelete({});'],
    ['a computed collection member', "await this.model['collection'].find({});"],
    ['a computed db member', 'const db = this.connection["db"];'],
    ['an alias of the collection', 'const col = this.model.collection;\ncol.find({});'],
    ['a cast alias of the collection', 'const c = this.identityModel.collection as unknown as C;'],
    ['an alias of the driver database', 'const db = this.connection.db;\nif (!db) throw e;'],
    ['the collections map of a connection', 'const all = this.connection.collections;'],
    ['the driver client of a connection', "this.connection.getClient().db('x');"],
    ['a destructured collection', 'const { collection } = this.model;\ncollection.find({});'],
    ['a destructured db', 'const { db } = this.userModel;'],
  ])('fails on %s and names the line it starts on', (_case, source) => {
    const { status, out } = guard(`// header\n${source}\n`);
    expect(status).toBe(1);
    expect(out).toContain('x.service.ts:2:');
  });

  it('passes an allowed file', () => {
    const source = "db.collection('tenants').find({});";
    expect(guard(source, 'infrastructure/multi-tenancy/migrate-tenant-data.ts').status).toBe(0);
  });
});
