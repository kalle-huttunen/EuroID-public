/**
 * activeRequestGrants on in-memory MongoDB: which entitlements of an identity's access requests
 * the mover and its preview keep (an active request still grants them).
 */
import mongoose, { Connection, Model } from 'mongoose';
import { closeTestDb, testDbUri } from '@testing/test-db';
import { activeRequestGrants } from './active-request-grants';
import { PROVISIONING_STALE_AFTER_MS } from './held-requests';
import {
  AccessRequest,
  AccessRequestSchema,
  type AccessRequestDocument,
} from './schemas/access-request.schema';
import {
  EntitlementCatalog,
  EntitlementCatalogSchema,
  type EntitlementCatalogDocument,
} from '../entitlement-catalog/schemas/entitlement-catalog.schema';

describe('activeRequestGrants (MongoDB)', () => {
  let connection: Connection;
  let model: Model<AccessRequestDocument>;
  let catalog: Model<EntitlementCatalogDocument>;

  beforeAll(async () => {
    connection = await mongoose.createConnection(testDbUri()).asPromise();
    model = connection.model(
      AccessRequest.name,
      AccessRequestSchema,
    ) as unknown as Model<AccessRequestDocument>;
    catalog = connection.model(
      EntitlementCatalog.name,
      EntitlementCatalogSchema,
    ) as unknown as Model<EntitlementCatalogDocument>;
  });

  afterAll(async () => {
    await connection?.close();
    await closeTestDb();
  });

  beforeEach(async () => {
    await model.collection.deleteMany({});
    await catalog.collection.deleteMany({});
  });

  let seq = 0;
  const entitlement = (system: string, nativeId?: string, entitlementType?: string) => ({
    catalogEntryId: `cat-${nativeId ?? 'none'}`,
    system,
    entitlementName: nativeId ?? 'unnamed',
    justification: 'needed',
    ...(nativeId ? { nativeId } : {}),
    ...(entitlementType ? { entitlementType } : {}),
  });
  const request = (over: Record<string, unknown>) =>
    model.collection.insertOne({
      requestId: `req-${++seq}`,
      tenantId: 'tenant-a',
      requesterId: 'requester-1',
      requesterEmail: 'r@acme.test',
      status: 'ACTIVE',
      entitlements: [],
      ...over,
    });

  it("returns the native ids of the identity's ACTIVE and PROVISIONING requests, by operation type", async () => {
    await request({
      targetIdentityId: 'id-1',
      entitlements: [
        entitlement('entra-id', 'g-sales', 'Group'),
        entitlement('entra-id', 'E3', 'License'),
        entitlement('entra-id', 'role-helpdesk', 'DirectoryRole'),
      ],
    });
    await request({
      targetIdentityId: 'id-1',
      status: 'PROVISIONING',
      entitlements: [entitlement('okta', 'okta-sales')],
    });
    // Its own request, made for no one else
    await request({ requesterId: 'id-1', entitlements: [entitlement('ad', 'CN=Sales')] });

    const grants = await activeRequestGrants(model, catalog, 'tenant-a', 'id-1');

    expect(grants).toEqual(
      expect.arrayContaining([
        { system: 'entra-id', type: 'group', nativeId: 'g-sales' },
        { system: 'entra-id', type: 'license', nativeId: 'E3' },
        { system: 'entra-id', type: 'role', nativeId: 'role-helpdesk' },
        { system: 'okta', type: 'group', nativeId: 'okta-sales' },
        { system: 'ad', type: 'group', nativeId: 'CN=Sales' },
      ]),
    );
    expect(grants).toHaveLength(5);
  });

  it('leaves out ended requests, entitlements without a native id, other identities and tenants', async () => {
    for (const status of ['PENDING', 'REJECTED', 'EXPIRED', 'REVOKED', 'CANCELLED']) {
      await request({
        targetIdentityId: 'id-1',
        status,
        entitlements: [entitlement('entra-id', `g-${status}`)],
      });
    }
    await request({ targetIdentityId: 'id-1', entitlements: [entitlement('entra-id')] });
    await request({ targetIdentityId: 'id-2', entitlements: [entitlement('entra-id', 'g-other')] });
    // Asked by id-1 for someone else
    await request({
      requesterId: 'id-1',
      targetIdentityId: 'id-3',
      entitlements: [entitlement('entra-id', 'g-for-3')],
    });
    await request({
      tenantId: 'tenant-b',
      targetIdentityId: 'id-1',
      entitlements: [entitlement('entra-id', 'g-tenant-b')],
    });

    await expect(activeRequestGrants(model, catalog, 'tenant-a', 'id-1')).resolves.toEqual([]);
  });

  // Final review AG5: a request left PROVISIONING by a lost run must not keep a ghost grant
  it('leaves out a request PROVISIONING for longer than PROVISIONING_STALE_AFTER_MS', async () => {
    const now = Date.now();
    await request({
      targetIdentityId: 'id-1',
      status: 'PROVISIONING',
      updatedAt: new Date(now - PROVISIONING_STALE_AFTER_MS - 60_000),
      entitlements: [entitlement('entra-id', 'g-stale')],
    });
    await request({
      targetIdentityId: 'id-1',
      status: 'PROVISIONING',
      updatedAt: new Date(now - 60_000),
      entitlements: [entitlement('entra-id', 'g-fresh')],
    });
    // ACTIVE counts whatever its last update
    await request({
      targetIdentityId: 'id-1',
      updatedAt: new Date(now - 10 * PROVISIONING_STALE_AFTER_MS),
      entitlements: [entitlement('entra-id', 'g-active')],
    });

    const grants = await activeRequestGrants(model, catalog, 'tenant-a', 'id-1');

    expect(grants.map((g) => g.nativeId).sort()).toEqual(['g-active', 'g-fresh']);
  });

  describe('the name the catalog gives a requested entitlement', () => {
    const FINANCE = '0b5c1f8e-3d2a-4c6b-9e7f-1a2b3c4d5e6f';
    const OTHER = '7d1e2f3a-4b5c-4d6e-8f9a-0b1c2d3e4f5a';
    const row = (over: Record<string, unknown>) =>
      catalog.collection.insertOne({
        tenantId: 'tenant-a',
        system: 'entra-id',
        type: 'Group',
        origin: 'EXTERNAL',
        governanceLevel: 'OPEN',
        ...over,
      });
    const financeRequest = () =>
      request({
        targetIdentityId: 'id-1',
        entitlements: [entitlement('entra-id', FINANCE, 'Group')],
      });

    // A policy may name the group by this name; the mover's removal then names it so
    it('carries the display name the catalog gives the native id', async () => {
      await financeRequest();
      await row({ nativeId: FINANCE, name: 'Finance Team' });
      // A row a policy registered by name before discovery found the group names no second one
      await row({ name: 'Finance Team', origin: 'POLICY', governanceLevel: 'STRICT' });

      await expect(activeRequestGrants(model, catalog, 'tenant-a', 'id-1')).resolves.toEqual([
        { system: 'entra-id', type: 'group', nativeId: FINANCE, name: 'Finance Team' },
      ]);
    });

    // Entra ID names are not unique: the name could be the other group, so it ties nothing
    it('carries no name a second entitlement of the system and type also has, in any case', async () => {
      await financeRequest();
      await row({ nativeId: FINANCE, name: 'Finance Team' });
      await row({ nativeId: OTHER, name: 'finance team' });

      await expect(activeRequestGrants(model, catalog, 'tenant-a', 'id-1')).resolves.toEqual([
        { system: 'entra-id', type: 'group', nativeId: FINANCE },
      ]);
    });

    // The request may name the system as the canvas does (entra); the catalog says entra-id
    it('finds the second carrier of the name in the catalog spelling of the request system', async () => {
      await request({
        targetIdentityId: 'id-1',
        entitlements: [entitlement('entra', FINANCE, 'Group')],
      });
      await row({ nativeId: FINANCE, name: 'Finance Team' });
      await row({ nativeId: OTHER, name: 'FINANCE TEAM' });

      await expect(activeRequestGrants(model, catalog, 'tenant-a', 'id-1')).resolves.toEqual([
        { system: 'entra', type: 'group', nativeId: FINANCE },
      ]);
    });

    // The case-insensitive match is simple case folding, as the query's regex compares: a name
    // in full-width letters is another name, so it does not make "Finance Team" ambiguous
    it('counts a name in another letter width as another name', async () => {
      await financeRequest();
      await row({ nativeId: FINANCE, name: 'Finance Team' });
      await row({ nativeId: OTHER, name: '\uFF26inance Team' });

      await expect(activeRequestGrants(model, catalog, 'tenant-a', 'id-1')).resolves.toEqual([
        { system: 'entra-id', type: 'group', nativeId: FINANCE, name: 'Finance Team' },
      ]);
    });

    // Review finding on 1f22b127: the name query ran with a case-insensitive collation no index
    // of the collection has, so it read every catalog row with a native id, of every tenant
    it('reads the carriers of the name through an index, fetching no row it does not return', async () => {
      await catalog.init();
      const others = (tenantId: string, system: string, count: number) =>
        catalog.collection.insertMany(
          Array.from({ length: count }, (_, i) => ({
            tenantId,
            system,
            type: 'Group',
            origin: 'EXTERNAL',
            governanceLevel: 'OPEN',
            nativeId: `${tenantId}-${system}-${i}`,
            name: `Group ${i}`,
          })),
        );
      await others('tenant-b', 'entra-id', 200);
      await others('tenant-a', 'okta', 200);
      await others('tenant-a', 'entra-id', 20);
      await financeRequest();
      await row({ nativeId: FINANCE, name: 'Finance Team' });
      const find = jest.spyOn(catalog, 'find');

      await activeRequestGrants(model, catalog, 'tenant-a', 'id-1');

      const queries = find.mock.results.map((r) => r.value as mongoose.Query<unknown, unknown>);
      find.mockRestore();
      const byName = queries.find((q) => 'name' in q.getFilter());
      expect(byName).toBeDefined();
      const explained = (await catalog.collection
        .find(byName!.getFilter() as Record<string, unknown>, {
          collation: byName!.getOptions().collation,
        })
        .explain('executionStats')) as {
        executionStats: { nReturned: number; totalDocsExamined: number };
        queryPlanner: { winningPlan: unknown };
      };
      expect(JSON.stringify(explained.queryPlanner.winningPlan)).toContain('IXSCAN');
      expect(explained.executionStats.nReturned).toBe(1);
      expect(explained.executionStats.totalDocsExamined).toBe(1);
    });

    it("reads no other tenant's catalog and no row of another type for the name", async () => {
      await financeRequest();
      await row({ tenantId: 'tenant-b', nativeId: FINANCE, name: 'Finance Team' });
      await row({ nativeId: FINANCE, name: 'Finance Admin', type: 'DirectoryRole' });

      await expect(activeRequestGrants(model, catalog, 'tenant-a', 'id-1')).resolves.toEqual([
        { system: 'entra-id', type: 'group', nativeId: FINANCE },
      ]);
    });
  });
});
