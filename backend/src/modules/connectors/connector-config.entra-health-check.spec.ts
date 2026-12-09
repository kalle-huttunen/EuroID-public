import * as http from 'http';
import type { AddressInfo } from 'net';
import type { ModuleRef } from '@nestjs/core';
import { Logger } from '@nestjs/common';
import { SECRET_PLACEHOLDER } from '@infrastructure/secrets/config-secret-mask';
import { EntraActivities } from '../../activities/entra.activities';
import { ConnectorConfigController } from './connector-config.controller';
import { ConnectorConfigService } from './connector-config.service';
import { PluginRegistryService } from './plugin/plugin-registry.service';
import { registerBuiltInConnectors } from './plugin/register-connectors';
import { EntraClient } from './entra-connector/entra.client';
import { EntraDiscoveryService } from './entra-connector/entra-discovery.service';
import { EntraService } from './entra-connector/entra.service';

type ControllerCtor = ConstructorParameters<typeof ConnectorConfigController>;
type ServiceCtor = ConstructorParameters<typeof ConnectorConfigService>;
type EntraServiceCtor = ConstructorParameters<typeof EntraService>;

const GOOD = { tenantId: 'contoso-tenant', clientId: 'euroid-app', clientSecret: 'right-secret' };
const STORED_SECRET = 'stored-entra-secret';

/**
 * POST /connectors/entra-id/health-check, the Design studio's Test Connection: the values typed
 * in the form are tested, and a failure says what to fix, so a wrong client secret, a wrong
 * tenant ID, a wrong client ID and missing admin consent read differently. Real controller,
 * config service, Entra ID activity, service and client, against an HTTP server that answers as
 * the token endpoint and Microsoft Graph answer those mistakes (no live tenant). Nothing the
 * server says beyond its codes, and no secret, reaches the answer or the log.
 */
describe('POST /connectors/entra-id/health-check', () => {
  const tokenRequests: Array<{ tenant: string; clientId: string; secret: string }> = [];
  let server: http.Server;
  let controller: ConnectorConfigController;
  let client: EntraClient;
  let entraService: EntraService;
  let installed: Record<string, Record<string, string>>;
  const logged: string[] = [];
  const user = { tenantId: 'tenant-a' } as Parameters<ConnectorConfigController['healthCheck']>[2];
  const previousEnv = {
    graph: process.env.ENTRA_GRAPH_BASE_URL,
    login: process.env.ENTRA_LOGIN_BASE_URL,
  };

  /** The token endpoint's and Graph's answers to the mistakes an admin makes. */
  const answer = (req: http.IncomingMessage, body: string, res: http.ServerResponse) => {
    const json = (status: number, data: unknown) =>
      res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(data));
    const tokenPath = /^\/login\/([^/]+)\/oauth2\/v2\.0\/token$/.exec(req.url ?? '');
    if (tokenPath) {
      const form = new URLSearchParams(body);
      const request = {
        tenant: decodeURIComponent(tokenPath[1]),
        clientId: form.get('client_id') ?? '',
        secret: form.get('client_secret') ?? '',
      };
      tokenRequests.push(request);
      const refuse = (status: number, code: number, error: string) =>
        json(status, {
          error,
          error_description: `AADSTS${code}: upstream text naming ${request.secret}. Trace ID: 1`,
          error_codes: [code],
        });
      if (request.tenant !== GOOD.tenantId) return refuse(400, 90002, 'invalid_request');
      if (!['euroid-app', 'no-consent-app'].includes(request.clientId)) {
        return refuse(400, 700016, 'unauthorized_client');
      }
      if (![GOOD.clientSecret, STORED_SECRET].includes(request.secret)) {
        return refuse(401, 7000215, 'invalid_client');
      }
      return json(200, { access_token: `token-for-${request.clientId}`, expires_in: 3600 });
    }
    if (req.url === '/graph/organization') {
      if (req.headers.authorization === 'Bearer token-for-no-consent-app') {
        return json(403, {
          error: { code: 'Authorization_RequestDenied', message: 'Insufficient privileges' },
        });
      }
      return json(200, { value: [{ id: 'org' }] });
    }
    return json(200, { value: [] });
  };

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => (body += chunk));
      req.on('end', () => answer(req, body, res));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    process.env.ENTRA_GRAPH_BASE_URL = `${base}/graph`;
    process.env.ENTRA_LOGIN_BASE_URL = `${base}/login`;

    // Resolves EntraService as Nest does, so the capability check makes its Graph call too
    const registry = new PluginRegistryService({ get: () => entraService } as unknown as ModuleRef);
    registerBuiltInConnectors(registry);
    const configModel = {
      findOne: (filter: { connectorName: string }) => ({
        exec: async () => {
          const config = installed[filter.connectorName];
          if (!config) return null;
          const doc = {
            connectorName: filter.connectorName,
            configEncrypted: JSON.stringify(config),
          };
          return { ...doc, toObject: () => ({ ...doc }) };
        },
      }),
    };
    const configService = new ConnectorConfigService(
      configModel as unknown as ServiceCtor[0],
      {} as ServiceCtor[1],
      { decrypt: (cipher: string) => cipher } as unknown as ServiceCtor[2],
      {} as ServiceCtor[3],
      registry,
    );
    const tokenCache = new Map<string, unknown>();
    client = new EntraClient(
      { get: () => undefined } as unknown as ConstructorParameters<typeof EntraClient>[0],
      {
        get: async (key: string) => tokenCache.get(key),
        set: async (key: string, value: unknown) => void tokenCache.set(key, value),
        del: async (key: string) => void tokenCache.delete(key),
      } as unknown as ConstructorParameters<typeof EntraClient>[1],
      {
        execute: (_name: string, fn: () => Promise<unknown>) => fn(),
      } as unknown as ConstructorParameters<typeof EntraClient>[2],
    );
    entraService = new EntraService(
      new EntraDiscoveryService(client, { get: () => undefined } as never),
      {} as EntraServiceCtor[1],
      {} as EntraServiceCtor[2],
      client,
      { resolve: async (config: unknown) => config } as unknown as EntraServiceCtor[4],
    );
    controller = new ConnectorConfigController(
      configService,
      registry,
      {} as ControllerCtor[2],
      new EntraActivities(entraService, {} as never, {} as never, {} as never),
      {} as ControllerCtor[4],
      {} as ControllerCtor[5],
      {} as ControllerCtor[6],
      {} as ControllerCtor[7],
      {} as ControllerCtor[8],
      {},
    );
  });

  afterAll(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    process.env.ENTRA_GRAPH_BASE_URL = previousEnv.graph;
    process.env.ENTRA_LOGIN_BASE_URL = previousEnv.login;
    if (previousEnv.graph === undefined) delete process.env.ENTRA_GRAPH_BASE_URL;
    if (previousEnv.login === undefined) delete process.env.ENTRA_LOGIN_BASE_URL;
  });

  beforeEach(() => {
    tokenRequests.length = 0;
    logged.length = 0;
    // The saved config names another app: only the form's values may be tested
    installed = {
      'entra-id': { tenantId: GOOD.tenantId, clientId: 'euroid-app', clientSecret: STORED_SECRET },
    };
    for (const level of ['log', 'warn', 'error', 'debug'] as const) {
      jest
        .spyOn(Logger.prototype, level)
        .mockImplementation((...args: unknown[]) => void logged.push(args.map(String).join(' ')));
    }
  });

  afterEach(() => jest.restoreAllMocks());

  const check = (config: Record<string, string>) =>
    controller.healthCheck('entra-id', { config }, user);

  it('tests the values typed in the form and answers healthy', async () => {
    const result = await check(GOOD);

    expect(result).toMatchObject({ healthy: true, connected: true });
    expect(result).not.toHaveProperty('error');
    expect(tokenRequests).toEqual([
      { tenant: GOOD.tenantId, clientId: 'euroid-app', secret: 'right-secret' },
    ]);
  });

  it.each([
    [
      'a wrong client secret',
      { ...GOOD, clientSecret: 'typo-secret' },
      /^Entra ID refused the client secret: .*\(AADSTS7000215\)\.$/,
    ],
    [
      'a wrong tenant ID',
      { ...GOOD, tenantId: 'fabrikam-tenant' },
      /^Entra ID knows no tenant with this Tenant ID: .*\(AADSTS90002\)\.$/,
    ],
    [
      'a wrong client ID',
      { ...GOOD, clientId: 'other-app' },
      /^Entra ID knows no application with this Client ID .*\(AADSTS700016\)\.$/,
    ],
    [
      'missing admin consent',
      { ...GOOD, clientId: 'no-consent-app' },
      /^Signed in, but Microsoft Graph refused to read the directory \(HTTP 403, Authorization_RequestDenied\): grant admin consent/,
    ],
    [
      'an empty client secret',
      { ...GOOD, clientSecret: '' },
      /^Entra ID config is incomplete \(empty: clientSecret\)/,
    ],
  ])('names %s, and keeps the secret and the upstream text out', async (_case, form, reason) => {
    const result = await check(form);

    expect(result).toMatchObject({ healthy: false, connected: false });
    expect((result as { error?: string }).error).toMatch(reason);
    const shown = JSON.stringify(result) + logged.join('\n');
    for (const secret of [form.clientSecret, STORED_SECRET, 'right-secret']) {
      if (secret) expect(shown).not.toContain(secret);
    }
    expect(shown).not.toContain('upstream text');
    expect(shown).not.toContain('Insufficient privileges');
  });

  it('sends one token request for a failed test, never a second one for the capabilities', async () => {
    const result = await check({ ...GOOD, clientSecret: 'once-only-typo' });

    expect(result).toMatchObject({ healthy: false });
    expect(tokenRequests).toHaveLength(1);
  });

  it.each([
    ['a Graph call', () => jest.spyOn(client, 'get')],
    ['the connection test itself', () => jest.spyOn(entraService, 'connectionProblem')],
  ])(
    'logs only the kind of an error of no known kind from %s, never its message',
    async (_where, spy) => {
      const MARKER = 'UPSTREAM-MARKER-7f3a';
      const upstream = Object.assign(new Error(`${MARKER}: body naming right-secret`), {
        code: 'ECONNRESET',
      });
      spy().mockRejectedValue(upstream);

      const result = await check({ ...GOOD, clientSecret: 'unknown-kind-secret' });

      expect(result).toMatchObject({
        healthy: false,
        error: 'The connection test failed: the API log names the kind of error.',
      });
      const log = logged.join('\n');
      expect(JSON.stringify(result) + log).not.toContain(MARKER);
      expect(log).not.toContain('right-secret');
      expect(log).toContain('Error, code ECONNRESET');
    },
  );

  it('tests the saved client secret in place of its mask, for the saved tenant and app', async () => {
    const result = await check({ ...GOOD, clientSecret: SECRET_PLACEHOLDER });

    expect(result).toMatchObject({ healthy: true });
    expect(tokenRequests.map((r) => r.secret)).toEqual([STORED_SECRET]);
  });
});
