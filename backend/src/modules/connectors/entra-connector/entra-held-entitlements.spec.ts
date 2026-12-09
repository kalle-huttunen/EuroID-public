/**
 * What an Entra ID account holds in directory roles and licenses, and the removal of a directory
 * role. The check of a backfilled access baseline reads tenant-wide role assignments and directly
 * assigned licenses; a role removal deletes the tenant-wide assignment, the scope
 * assignDirectoryRole writes, and never one scoped to an administrative unit.
 *
 * The real EntraClient and EntraEntitlementsService run against axios mocks of the token
 * endpoint and Graph, answering as Microsoft documents it (roleAssignment with directoryScopeId,
 * user.licenseAssignmentStates with assignedByGroup, error bodies `{ error: { code, message } }`).
 * Not run against a live tenant.
 */
import axios from 'axios';
import type { ConfigService } from '@nestjs/config';
import { NotFoundException } from '@nestjs/common';
import type { Cache } from 'cache-manager';
import { EntraClient } from './entra.client';
import { EntraEntitlementsService } from './entra-entitlements.service';
import type { ConnectorCircuitBreakerService } from '@infrastructure/resilience/connector-circuit-breaker';

jest.mock('axios', () => {
  const actual = jest.requireActual<typeof import('axios')>('axios');
  return {
    __esModule: true,
    default: {
      get: jest.fn(),
      post: jest.fn(),
      patch: jest.fn(),
      delete: jest.fn(),
      isAxiosError: actual.isAxiosError,
    },
  };
});
// A nextLink is SSRF-checked with a DNS lookup; the mocked Graph host needs none
jest.mock('@infrastructure/url-validation/ssrf-guard', () => ({
  ...jest.requireActual('@infrastructure/url-validation/ssrf-guard'),
  validateUrlForFetch: jest.fn().mockResolvedValue(undefined),
}));
const http = axios as unknown as Record<'get' | 'post' | 'patch' | 'delete', jest.Mock>;

const GRAPH = 'https://graph.microsoft.com/v1.0';
const USER = '0f0f0f0f-0000-4000-8000-000000000001';
const HELPDESK = '729827e3-9c14-49f7-bb1b-9608f156bbb8';
const USER_ADMIN = 'fe930be7-5e62-47db-91af-98c3a49a38b1';
const BILLING = 'b0f54661-2d74-4c50-afa3-1ec803f12efe';
const E3 = '6fd2c87f-b296-42f0-b197-1e91e994b900';
const E5 = 'c7df2760-2c81-4ef7-b578-5b5392b571df';
const EMS = 'efccb6f7-5641-4e0e-bd10-b4976e1bf68e';
const SALES_GROUP = '22222222-2222-2222-2222-222222222222';

type Answer = { status?: number; data?: unknown; error?: { code: string; message: string } };
type Route = { method: keyof typeof http; path: RegExp; answer: () => Answer };

let routes: Route[];

function answerFor(method: keyof typeof http, url: string) {
  if (url.includes('/oauth2/v2.0/token')) {
    return Promise.resolve({ data: { access_token: 'token', expires_in: 3600 } });
  }
  const path = decodeURIComponent(url.replace(GRAPH, ''));
  const route = routes.find((r) => r.method === method && r.path.test(path));
  if (!route) return Promise.reject(new Error(`unexpected Graph call: ${method} ${path}`));
  const { status = 200, data = {}, error } = route.answer();
  if (status < 400) return Promise.resolve({ status, data });
  return Promise.reject({
    isAxiosError: true,
    message: `Request failed with status code ${status}`,
    response: { status, data: { error }, headers: {} },
  });
}

const ok = (data: unknown = {}): Answer => ({ data });
const notFound = (): Answer => ({
  status: 404,
  error: { code: 'Request_ResourceNotFound', message: `Resource '${USER}' does not exist.` },
});

function setup() {
  const env: Record<string, string> = {
    ENTRA_TENANT_ID: 'tenant',
    ENTRA_CLIENT_ID: 'client',
    ENTRA_CLIENT_SECRET: 'secret',
    ENTRA_DEFAULT_DOMAIN: 'corp.test',
  };
  const config = { get: (key: string) => env[key] } as unknown as ConfigService;
  const client = new EntraClient(
    config,
    { get: async () => undefined, set: async () => undefined } as unknown as Cache,
    {
      execute: (_c: string, fn: () => Promise<unknown>) => fn(),
    } as unknown as ConnectorCircuitBreakerService,
  );
  return new EntraEntitlementsService(client, config);
}

/** The Graph calls made with this method, as paths without the base URL. */
const calls = (method: keyof typeof http) =>
  http[method].mock.calls
    .map(([url]) => decodeURIComponent(String(url).replace(GRAPH, '')))
    .filter((path) => !path.includes('/oauth2/'));

const assignment = (id: string, roleDefinitionId: string, directoryScopeId?: string) => ({
  id,
  principalId: USER,
  roleDefinitionId,
  ...(directoryScopeId !== undefined ? { directoryScopeId } : {}),
});

beforeEach(() => {
  routes = [];
  for (const method of ['get', 'post', 'patch', 'delete'] as const) {
    http[method].mockReset();
    http[method].mockImplementation((url: string) => answerFor(method, url));
  }
});

describe('removing a directory role', () => {
  const remove = () =>
    setup().syncDirectoryRoles(USER, [{ type: 'role', action: 'remove', targetId: HELPDESK }]);

  it('removes the tenant-wide assignment when the user also holds the role in an administrative unit', async () => {
    routes.push(
      {
        method: 'get',
        path: /^\/roleManagement\/directory\/roleAssignments\?\$filter=/,
        answer: () =>
          ok({
            value: [
              assignment('scoped-1', HELPDESK, '/administrativeUnits/au-1'),
              assignment('tenant-1', HELPDESK, '/'),
            ],
          }),
      },
      {
        method: 'delete',
        path: /^\/roleManagement\/directory\/roleAssignments\/tenant-1$/,
        answer: () => ({ status: 204 }),
      },
    );

    const result = await remove();

    expect(result.map((r) => r.outcome)).toEqual(['applied']);
    expect(calls('delete')).toEqual(['/roleManagement/directory/roleAssignments/tenant-1']);
  });

  it('reports no change when the user holds the role only in an administrative unit', async () => {
    routes.push({
      method: 'get',
      path: /^\/roleManagement\/directory\/roleAssignments\?\$filter=/,
      answer: () => ok({ value: [assignment('scoped-1', HELPDESK, '/administrativeUnits/au-1')] }),
    });

    const result = await remove();

    expect(result.map((r) => r.outcome)).toEqual(['unchanged']);
    expect(calls('delete')).toEqual([]);
  });

  it('quotes the user id and the role id as OData string literals in the filter', async () => {
    routes.push({
      method: 'get',
      path: /^\/roleManagement\/directory\/roleAssignments\?\$filter=/,
      answer: () => ok({ value: [] }),
    });

    await setup().syncDirectoryRoles("o'brien", [
      { type: 'role', action: 'remove', targetId: "x' or principalId ne '" },
    ]);

    expect(calls('get')).toEqual([
      "/roleManagement/directory/roleAssignments?$filter=principalId eq 'o''brien'" +
        " and roleDefinitionId eq 'x'' or principalId ne '''",
    ]);
  });
});

describe('reading what an account holds', () => {
  it('answers the tenant-wide role assignments of every page', async () => {
    const next = `${GRAPH}/roleManagement/directory/roleAssignments?$skiptoken=page2`;
    routes.push(
      {
        method: 'get',
        path: /^\/roleManagement\/directory\/roleAssignments\?\$filter=principalId eq '[^']+'$/,
        answer: () =>
          ok({
            value: [
              assignment('a-1', HELPDESK, '/'),
              assignment('a-2', USER_ADMIN, '/administrativeUnits/au-1'),
            ],
            '@odata.nextLink': next,
          }),
      },
      {
        method: 'get',
        path: /^\/roleManagement\/directory\/roleAssignments\?\$skiptoken=page2$/,
        answer: () => ok({ value: [assignment('a-3', BILLING)] }),
      },
    );

    await expect(setup().listUserRoleDefinitionIds(USER)).resolves.toEqual([HELPDESK, BILLING]);
    expect(calls('get')[0]).toBe(
      `/roleManagement/directory/roleAssignments?$filter=principalId eq '${USER}'`,
    );
  });

  it('answers the part numbers of licenses assigned directly and leaves out those inherited from a group', async () => {
    routes.push(
      {
        method: 'get',
        path: new RegExp(`^/users/${USER}\\?\\$select=licenseAssignmentStates$`),
        answer: () =>
          ok({
            licenseAssignmentStates: [
              { skuId: E3, assignedByGroup: null, state: 'Active' },
              { skuId: E5, assignedByGroup: SALES_GROUP, state: 'Active' },
              { skuId: EMS, assignedByGroup: SALES_GROUP, state: 'Active' },
              { skuId: EMS, assignedByGroup: null, state: 'Active' },
            ],
          }),
      },
      {
        method: 'get',
        path: /^\/subscribedSkus$/,
        answer: () =>
          ok({
            value: [
              { skuPartNumber: 'ENTERPRISEPACK', skuId: E3 },
              { skuPartNumber: 'ENTERPRISEPREMIUM', skuId: E5 },
              { skuPartNumber: 'EMS', skuId: EMS },
            ],
          }),
      },
    );

    await expect(setup().listUserDirectLicenses(USER)).resolves.toEqual(['ENTERPRISEPACK', 'EMS']);
  });

  it('fails for a user Graph does not know', async () => {
    routes.push(
      {
        method: 'get',
        path: /^\/roleManagement\/directory\/roleAssignments\?\$filter=/,
        answer: () => ok({ value: [] }),
      },
      { method: 'get', path: new RegExp(`^/users/${USER}\\?`), answer: notFound },
    );
    const service = setup();

    await expect(service.listUserRoleDefinitionIds(USER)).rejects.toBeInstanceOf(NotFoundException);
    await expect(service.listUserDirectLicenses(USER)).rejects.toBeInstanceOf(NotFoundException);
  });

  it("answers the tenant's SKUs with part number and id from the list the license reads cache", async () => {
    routes.push(
      {
        method: 'get',
        path: /^\/users\/[^?]+\?\$select=licenseAssignmentStates$/,
        answer: () => ok({ licenseAssignmentStates: [{ skuId: E3, assignedByGroup: null }] }),
      },
      {
        method: 'get',
        path: /^\/subscribedSkus$/,
        answer: () =>
          ok({
            value: [
              { skuPartNumber: 'ENTERPRISEPACK', skuId: E3 },
              { skuPartNumber: 'EMS', skuId: EMS },
              { skuId: E5 },
            ],
          }),
      },
    );
    const service = setup();

    await service.listUserDirectLicenses(USER);
    await expect(service.listTenantSkus()).resolves.toEqual([
      { skuPartNumber: 'ENTERPRISEPACK', skuId: E3 },
      { skuPartNumber: 'EMS', skuId: EMS },
    ]);
    expect(calls('get').filter((p) => p === '/subscribedSkus')).toHaveLength(1);
  });

  it('reads the SKU list once for two users of one config', async () => {
    const OTHER = '0f0f0f0f-0000-4000-8000-000000000002';
    routes.push(
      {
        method: 'get',
        path: /^\/users\/[^?]+\?\$select=licenseAssignmentStates$/,
        answer: () => ok({ licenseAssignmentStates: [{ skuId: E3, assignedByGroup: null }] }),
      },
      {
        method: 'get',
        path: /^\/subscribedSkus$/,
        answer: () => ok({ value: [{ skuPartNumber: 'ENTERPRISEPACK', skuId: E3 }] }),
      },
    );
    const service = setup();

    await expect(service.listUserDirectLicenses(USER)).resolves.toEqual(['ENTERPRISEPACK']);
    await expect(service.listUserDirectLicenses(OTHER)).resolves.toEqual(['ENTERPRISEPACK']);
    expect(calls('get').filter((p) => p === '/subscribedSkus')).toHaveLength(1);
  });
});
