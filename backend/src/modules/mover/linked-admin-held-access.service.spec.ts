/**
 * What one linked admin account holds in one target, against mocked connector services. The
 * read lists everything the account holds, finds the account as the removal does, answers
 * no-account only for a positive "not found" and unreadable for everything else, and never
 * waits on a target longer than the read timeout.
 */
import { HttpStatus } from '@nestjs/common';
import { ConnectorException } from '@shared/exceptions/domain-exceptions';
import type { MoverConnector } from '@shared/types/mover';
import type { PamConfig } from '@infrastructure/config/pam.config';
import type { ConfigActivities } from '../../activities/config.activities';
import type { AdService } from '../connectors/ad-connector/ad.service';
import type { EntraService } from '../connectors/entra-connector/entra.service';
import type { OktaService } from '../connectors/okta-connector/okta.service';
import type { SCIMService } from '../connectors/scim-connector/scim.service';
import type { IdentityService } from '../identity/identity.service';
import type { IdentityDocument } from '../identity/schemas/identity.schema';
import { LinkedAdminAccessService } from './linked-admin-access.service';
import { LinkedAdminHeldAccessService } from './linked-admin-held-access.service';
import { MoverTargetAccounts } from './mover-target-accounts.service';
import type { MoverTargetAccessService } from './mover-target-access.service';

const TENANT = 'tenant-a';
const ADMIN_OBJ = '0f0f0f0f-0000-4000-8000-00000000000a';
const SALES = '11111111-1111-1111-1111-111111111111';
const AU = '22222222-2222-2222-2222-222222222222';
const GLOBAL_ADMIN = '62e90394-69f5-4237-9190-012177145e10';
const HELPDESK = '729827e3-9c14-49f7-bb1b-9608f156bbb8';
const ADMIN_DN = 'CN=adm-ada,OU=Admins,DC=acme,DC=test';
const DOMAIN_ADMINS = 'CN=Domain Admins,CN=Users,DC=acme,DC=test';
const PERSON_EMAIL = 'ada@acme.test';
const ADMIN_UPN = 'adm-ada.t0@acme.test';
const ENTRA_CONFIG = { tenantId: 'entra-tenant', clientId: 'c', clientSecret: 's' };

function admin(over: Record<string, unknown> = {}): IdentityDocument {
  return {
    _id: 'adm-1',
    tenantId: TENANT,
    parentIdentityId: 'person-1',
    profile: { email: ADMIN_UPN, employmentType: 'ADMIN_ACCOUNT' },
    sources: [
      { sourceName: 'entra-id', externalId: ADMIN_OBJ, sourceRole: 'target' },
      { sourceName: 'ad', externalId: ADMIN_DN, sourceRole: 'target' },
      { sourceName: 'okta', externalId: '00uadm', sourceRole: 'target' },
      { sourceName: 'scim', externalId: 'scim-adm', sourceRole: 'target' },
    ],
    provisioning: [
      { targetSystem: 'entra-id', status: 'SYNCED', accountId: ADMIN_OBJ },
      { targetSystem: 'ad', status: 'SYNCED' },
    ],
    ...over,
  } as unknown as IdentityDocument;
}

const membership = (id: string, displayName: string, odataType = '#microsoft.graph.group') => ({
  id,
  displayName,
  odataType,
});

function setup(options: { timeoutMs?: number; configs?: Record<string, unknown> } = {}) {
  const entraService = {
    checkUserExists: jest.fn(
      async (id: string, _config?: unknown) =>
        (id === ADMIN_OBJ ? ADMIN_OBJ : null) as string | null,
    ),
    findAccountIdByIdentifiers: jest.fn(async () => null as string | null),
    listUserMemberships: jest.fn(async (_id: string, _config?: unknown) => [
      membership(SALES, 'Privileged Sales'),
      membership(AU, 'Finland AU', '#microsoft.graph.administrativeUnit'),
      membership('role-instance-1', 'Global Administrator', '#microsoft.graph.directoryRole'),
    ]),
    listUserRoleDefinitionIds: jest.fn(async (_id: string, _config?: unknown) => [
      GLOBAL_ADMIN,
      HELPDESK,
      GLOBAL_ADMIN,
    ]),
  };
  const adService = {
    getUserGroupDns: jest.fn(async (_c: unknown, dn: string) =>
      dn === ADMIN_DN ? [DOMAIN_ADMINS] : null,
    ),
    getUserByEmail: jest.fn(async () => null as { id: string } | null),
  };
  const oktaService = {
    listUserGroups: jest.fn(async (id: string) =>
      id === '00uadm'
        ? [
            { id: '00gadmins00000000001', type: 'OKTA_GROUP', profile: { name: 'Okta Admins' } },
            { id: '00gapp00000000000002', type: 'APP_GROUP', profile: { name: 'App' } },
            { id: '00gother000000000003', type: 'OTHER', profile: { name: 'Other' } },
            { id: '00geveryone000000004', type: 'BUILT_IN', profile: { name: 'Everyone' } },
          ]
        : null,
    ),
    findUserIdByLogin: jest.fn(async () => null as string | null),
  };
  const scimService = {
    getUserGroups: jest.fn(
      async (_c: unknown, id: string) =>
        (id === 'scim-adm'
          ? [
              { value: 'grp-admins', display: 'Admins', type: 'direct' },
              { value: 'grp-nested', display: 'Nested', type: 'indirect' },
            ]
          : null) as Array<{ value: string; display?: string; type?: string }> | null | undefined,
    ),
    findUserIdByIdentifiers: jest.fn(async () => null as string | null),
  };
  const configs: Record<string, unknown> = options.configs ?? {
    'entra-id': ENTRA_CONFIG,
    ad: { host: 'ldap.acme.test', baseDn: 'DC=acme,DC=test' },
    scim: { baseUrl: 'https://scim.acme.test/v2', authType: 'bearer' },
  };
  const configActivities = {
    getConnectorConfig: jest.fn(async (id: string) => configs[id] ?? null),
    getActiveTargetSystems: jest.fn(async () =>
      options.configs ? [] : ['entra-id', 'ad', 'okta', 'scim'],
    ),
  };
  const accounts = new MoverTargetAccounts(
    entraService as unknown as EntraService,
    adService as unknown as AdService,
    oktaService as unknown as OktaService,
    scimService as unknown as SCIMService,
  );
  const removal = new LinkedAdminAccessService(
    {} as unknown as IdentityService,
    configActivities as unknown as ConfigActivities,
    entraService as unknown as EntraService,
    {} as unknown as MoverTargetAccessService,
  );
  const service = new LinkedAdminHeldAccessService(
    removal,
    accounts,
    entraService as unknown as EntraService,
    configActivities as unknown as ConfigActivities,
    { adminAccessReadTimeoutMs: options.timeoutMs ?? 15_000 } as PamConfig,
  );
  return { service, entraService, adService, oktaService, scimService, configActivities };
}

const allMocks = (m: ReturnType<typeof setup>) => [
  ...Object.values(m.entraService),
  ...Object.values(m.adService),
  ...Object.values(m.oktaService),
  ...Object.values(m.scimService),
];

describe('LinkedAdminHeldAccessService.read', () => {
  afterEach(() => jest.useRealTimers());

  it("lists an Entra ID admin account's groups and administrative units, and each tenant-wide role once by its role definition id", async () => {
    const { service } = setup();
    const read = await service.read('entra', admin(), TENANT);
    expect(read).toEqual({
      outcome: 'read',
      accountId: ADMIN_OBJ,
      held: [
        { kind: 'group', nativeId: SALES, name: 'Privileged Sales' },
        { kind: 'administrative-unit', nativeId: AU, name: 'Finland AU' },
        { kind: 'directory-role', nativeId: GLOBAL_ADMIN },
        { kind: 'directory-role', nativeId: HELPDESK },
      ],
    });
  });

  it("reads Entra ID on the canvas node's config, with the account the removal finds", async () => {
    const m = setup();
    // No live recorded id: the removal's lookup falls back to the admin UPN
    m.entraService.checkUserExists.mockImplementation(async (id: string) =>
      id === ADMIN_UPN ? ADMIN_OBJ : null,
    );
    const read = await m.service.read('entra', admin({ sources: [], provisioning: [] }), TENANT);
    expect(read.outcome).toBe('read');
    expect(m.configActivities.getConnectorConfig).toHaveBeenCalledWith('entra-id', TENANT);
    expect(m.entraService.checkUserExists).toHaveBeenCalledWith(ADMIN_UPN, ENTRA_CONFIG);
    expect(m.entraService.listUserMemberships).toHaveBeenCalledWith(ADMIN_OBJ, ENTRA_CONFIG);
    expect(m.entraService.listUserRoleDefinitionIds).toHaveBeenCalledWith(ADMIN_OBJ, ENTRA_CONFIG);
  });

  it.each<[MoverConnector, string]>([
    ['entra', 'Entra ID'],
    ['ad', 'Active Directory'],
    ['okta', 'Okta'],
    ['scim', 'SCIM'],
  ])(
    'answers unreadable without calling the target when the system is not on the canvas (%s)',
    async (connector, name) => {
      const m = setup({ configs: {} });
      const read = await m.service.read(connector, admin(), TENANT);
      expect(read).toEqual({
        outcome: 'unreadable',
        reason: `${name} is not an active target on the canvas, so the admin account there was not read.`,
      });
      for (const mock of allMocks(m)) expect(mock).not.toHaveBeenCalled();
    },
  );

  it.each<[MoverConnector, 'getConnectorConfig' | 'getActiveTargetSystems']>([
    ['entra', 'getConnectorConfig'],
    ['ad', 'getConnectorConfig'],
    ['scim', 'getConnectorConfig'],
    ['okta', 'getActiveTargetSystems'],
  ])(
    'answers unreadable when the canvas cannot be read, without calling the target (%s)',
    async (connector, lookup) => {
      const m = setup();
      m.configActivities[lookup].mockRejectedValue(
        new Error('Blueprint read failed for ada@acme.test'),
      );
      const read = await m.service.read(connector, admin(), TENANT);
      expect(read.outcome).toBe('unreadable');
      if (read.outcome !== 'unreadable') return;
      expect(read.reason).toContain('Blueprint read failed');
      expect(read.reason).not.toContain('ada@acme.test');
      for (const mock of allMocks(m)) expect(mock).not.toHaveBeenCalled();
    },
  );

  it('answers no-account with the stale-entry reason when Graph answers 404 for the recorded id and for the UPN', async () => {
    const m = setup();
    m.entraService.checkUserExists.mockResolvedValue(null);
    const read = await m.service.read('entra', admin(), TENANT);
    expect(read.outcome).toBe('no-account');
    expect(read).toEqual({
      outcome: 'no-account',
      reason: expect.stringContaining('provisioning entry for the system still names an account'),
    });
    expect(m.entraService.checkUserExists).toHaveBeenCalledWith(ADMIN_OBJ, ENTRA_CONFIG);
    expect(m.entraService.checkUserExists).toHaveBeenCalledWith(ADMIN_UPN, ENTRA_CONFIG);
    expect(m.entraService.listUserMemberships).not.toHaveBeenCalled();
  });

  it.each<[string, unknown, boolean]>([
    ['a 403', new ConnectorException('Insufficient privileges', HttpStatus.FORBIDDEN), false],
    ['a 500', Object.assign(new Error('Graph failed'), { response: { status: 500 } }), true],
    ['a 429', Object.assign(new Error('Too many'), { response: { status: 429 } }), true],
    ['a network error', new Error('ECONNRESET'), true],
  ])(
    'answers unreadable for any other Entra ID failure, and marks the ones without an answer as transport (%s)',
    async (_label, error, transport) => {
      const m = setup();
      m.entraService.listUserMemberships.mockRejectedValue(error);
      const read = await m.service.read('entra', admin(), TENANT);
      expect(read.outcome).toBe('unreadable');
      if (read.outcome !== 'unreadable') return;
      expect(read.reason).toContain((error as Error).message);
      if (transport) expect(read.transport).toBe(true);
      else expect(read.transport).toBeUndefined();
    },
  );

  it('answers unreadable with transport when the target does not answer within the timeout', async () => {
    jest.useFakeTimers();
    const m = setup({ timeoutMs: 15_000 });
    m.entraService.listUserMemberships.mockReturnValue(new Promise(() => undefined));
    const pending = m.service.read('entra', admin(), TENANT);
    await jest.advanceTimersByTimeAsync(15_000);
    await expect(pending).resolves.toEqual({
      outcome: 'unreadable',
      reason: 'Entra ID did not answer within 15 seconds.',
      transport: true,
    });
  });

  it('lists AD groups by DN, Okta groups by kind without BUILT_IN, and SCIM groups with nested ones marked', async () => {
    const { service } = setup();
    await expect(service.read('ad', admin(), TENANT)).resolves.toEqual({
      outcome: 'read',
      accountId: ADMIN_DN,
      held: [{ kind: 'group', nativeId: DOMAIN_ADMINS }],
    });
    await expect(service.read('okta', admin(), TENANT)).resolves.toEqual({
      outcome: 'read',
      accountId: '00uadm',
      held: [
        { kind: 'group', nativeId: '00gadmins00000000001', name: 'Okta Admins' },
        { kind: 'app-group', nativeId: '00gapp00000000000002', name: 'App' },
        { kind: 'other-group', nativeId: '00gother000000000003', name: 'Other' },
      ],
    });
    await expect(service.read('scim', admin(), TENANT)).resolves.toEqual({
      outcome: 'read',
      accountId: 'scim-adm',
      held: [
        { kind: 'group', nativeId: 'grp-admins', name: 'Admins' },
        { kind: 'indirect-group', nativeId: 'grp-nested', name: 'Nested' },
      ],
    });
  });

  it('answers no-account for an AD or Okta account the target says it does not have, and unreadable for a SCIM account that cannot be found', async () => {
    const m = setup();
    m.adService.getUserGroupDns.mockResolvedValue(null);
    m.oktaService.listUserGroups.mockResolvedValue(null);
    m.scimService.getUserGroups.mockResolvedValue(null);
    expect((await m.service.read('ad', admin(), TENANT)).outcome).toBe('no-account');
    expect((await m.service.read('okta', admin(), TENANT)).outcome).toBe('no-account');
    const scim = await m.service.read('scim', admin(), TENANT);
    expect(scim.outcome).toBe('unreadable');
    expect(scim).not.toHaveProperty('transport');
  });

  it('answers unreadable when a SCIM target returns no memberships on the user', async () => {
    const m = setup();
    m.scimService.getUserGroups.mockResolvedValue(undefined);
    const read = await m.service.read('scim', admin(), TENANT);
    expect(read).toEqual({
      outcome: 'unreadable',
      reason: expect.stringContaining('returns no group memberships on the user'),
    });
  });

  it('masks addresses and the names in DNs in the reason', async () => {
    const m = setup();
    m.adService.getUserGroupDns.mockRejectedValue(
      new ConnectorException(`LDAP refused ${ADMIN_DN} for ${ADMIN_UPN}`, HttpStatus.FORBIDDEN),
    );
    const read = await m.service.read('ad', admin(), TENANT);
    expect(read.outcome).toBe('unreadable');
    if (read.outcome !== 'unreadable') return;
    expect(read.reason).not.toContain('adm-ada');
    expect(read.reason).toContain('CN=•••');
  });

  it('asks every connector about the admin identity only', async () => {
    const m = setup();
    for (const connector of ['entra', 'ad', 'okta', 'scim'] as const) {
      await m.service.read(connector, admin(), TENANT);
    }
    const calls = allMocks(m).flatMap((mock) => (mock as jest.Mock).mock.calls);
    expect(calls.length).toBeGreaterThan(0);
    const text = JSON.stringify(calls);
    expect(text).not.toContain(PERSON_EMAIL);
    expect(text).not.toContain('person-1');
  });
});
