/**
 * Which of the given candidates an identity's account holds, per connector, against mocked
 * connector services. The answer is a subset of the candidates: the reader never lists what an
 * account holds on its own. A display name counts only through the group the grant path
 * resolves it to, and an account that cannot be read fails instead of holding nothing.
 */
import { HttpStatus } from '@nestjs/common';
import { ConnectorException } from '@shared/exceptions/domain-exceptions';
import type { BaselineCandidate } from '@shared/types/baseline-check';
import type { MoverConnector } from '@shared/types/mover';
import type { ConfigActivities } from '../../activities/config.activities';
import type { AdService } from '../connectors/ad-connector/ad.service';
import type { EntraService } from '../connectors/entra-connector/entra.service';
import type { OktaService } from '../connectors/okta-connector/okta.service';
import type { SCIMService } from '../connectors/scim-connector/scim.service';
import type { IdentityDocument } from '../identity/schemas/identity.schema';
import { MoverHeldAccessService } from './mover-held-access.service';
import { MoverTargetAccounts } from './mover-target-accounts.service';

const TENANT = 'tenant-a';
const OBJ = '0f0f0f0f-0000-4000-8000-000000000001';
const SALES = '11111111-1111-1111-1111-111111111111';
const SALES_COPY = '33333333-3333-3333-3333-333333333333';
const HELPDESK = '729827e3-9c14-49f7-bb1b-9608f156bbb8';
const E3 = '6fd2c87f-b296-42f0-b197-1e91e994b900';
const USER_DN = 'CN=Ada Lovelace,OU=Users,DC=acme,DC=test';
const SALES_DN = 'CN=Sales,OU=Groups,DC=acme,DC=test';
// Okta answers group ids of 20 letters and digits ('00g' + 17)
const OKTA_SALES = '00g1salesgroup000001';
const OKTA_APP = '00g1appgroup00000002';
const OKTA_OTHER = '00g1othergroup000003';

const group = (targetId: string, sourcePolicy = 'Sales'): BaselineCandidate => ({
  type: 'group',
  targetId,
  sourcePolicy,
});

function identity(over: Record<string, unknown> = {}): IdentityDocument {
  return {
    _id: 'id-1',
    profile: { email: 'ada@acme.test', userPrincipalName: 'ada@corp.acme.test' },
    sources: [
      { sourceName: 'entra-id', externalId: OBJ, sourceRole: 'target' },
      { sourceName: 'ad', externalId: USER_DN, sourceRole: 'target' },
      { sourceName: 'okta', externalId: '00u1', sourceRole: 'target' },
      { sourceName: 'scim', externalId: 'scim-1', sourceRole: 'target' },
    ],
    provisioning: [{ targetSystem: 'entra-id', status: 'SYNCED' }],
    ...over,
  } as unknown as IdentityDocument;
}

const membership = (id: string, displayName: string, odataType = '#microsoft.graph.group') => ({
  id,
  displayName,
  odataType,
});

function setup() {
  const entraService = {
    checkUserExists: jest.fn(async (id: string) => (id === OBJ ? OBJ : null) as string | null),
    findAccountIdByIdentifiers: jest.fn(async () => null as string | null),
    listUserMemberships: jest.fn(async () => [membership(SALES, 'Sales Team')]),
    resolveGroupId: jest.fn(async (): Promise<string | null> => SALES),
    listUserRoleDefinitionIds: jest.fn(async () => [HELPDESK]),
    listUserDirectLicenses: jest.fn(async () => ['ENTERPRISEPACK']),
    listTenantSkus: jest.fn(async () => [
      { skuPartNumber: 'ENTERPRISEPACK', skuId: E3 },
      { skuPartNumber: 'ENTERPRISEPREMIUM', skuId: '22222222-0000-4000-8000-0000000000e5' },
    ]),
  };
  const adService = {
    getUserGroupDns: jest.fn(async (_c: unknown, dn: string) =>
      dn === USER_DN ? [' cn=sales , ou=groups,dc=acme,dc=test'] : null,
    ),
    getUserByEmail: jest.fn(async () => null as { id: string } | null),
  };
  const oktaService = {
    listUserGroups: jest.fn(async (id: string) =>
      id === '00u1'
        ? [
            { id: OKTA_SALES, type: 'OKTA_GROUP', profile: { name: 'Sales' } },
            { id: OKTA_APP, type: 'APP_GROUP', profile: { name: 'App' } },
          ]
        : null,
    ),
    findUserIdByLogin: jest.fn(async () => null as string | null),
  };
  const scimService = {
    getUserGroups: jest.fn(
      async (_c: unknown, id: string) =>
        (id === 'scim-1'
          ? [
              { value: 'grp-sales', display: 'Sales', type: 'direct' },
              { value: 'grp-eng', display: 'Engineering', type: 'indirect' },
            ]
          : null) as Array<{ value: string; display?: string; type?: string }> | null | undefined,
    ),
    findUserIdByIdentifiers: jest.fn(async () => null as string | null),
    resolveGroupIdsByDisplayName: jest.fn(
      async (): Promise<Array<{ id: string; displayName?: string }>> => [],
    ),
  };
  const configs: Record<string, unknown> = {
    ad: { host: 'ldap.acme.test', baseDn: 'DC=acme,DC=test' },
    scim: { baseUrl: 'https://scim.acme.test/v2', authType: 'bearer' },
  };
  const configActivities = {
    getConnectorConfig: jest.fn(async (id: string) => configs[id] ?? null),
  };
  const accounts = new MoverTargetAccounts(
    entraService as unknown as EntraService,
    adService as unknown as AdService,
    oktaService as unknown as OktaService,
    scimService as unknown as SCIMService,
  );
  const service = new MoverHeldAccessService(
    accounts,
    entraService as unknown as EntraService,
    configActivities as unknown as ConfigActivities,
    scimService as unknown as SCIMService,
  );
  return { service, entraService, adService, oktaService, scimService };
}

describe('MoverHeldAccessService.held', () => {
  it('never returns a membership no candidate names', async () => {
    const { service, entraService } = setup();
    entraService.listUserMemberships.mockResolvedValue(
      Array.from({ length: 10 }, (_, i) =>
        membership(`${i}${SALES.slice(1)}`, i === 1 ? 'Sales Team' : `Group ${i}`),
      ),
    );

    const answer = await service.held('entra', identity(), [group(SALES)], TENANT);

    expect(answer.held).toEqual([
      { type: 'group', targetId: SALES, nativeId: SALES, name: 'Sales Team' },
    ]);
    expect(answer.unreadable).toEqual([]);
  });

  it('Entra ID: a candidate named by object id is held when the account is a member of that group', async () => {
    const { service, entraService } = setup();

    const answer = await service.held('entra', identity(), [group(SALES.toUpperCase())], TENANT);

    expect(answer.held).toEqual([
      { type: 'group', targetId: SALES.toUpperCase(), nativeId: SALES, name: 'Sales Team' },
    ]);
    expect(entraService.checkUserExists).toHaveBeenCalledWith(OBJ);
    expect(entraService.listUserMemberships).toHaveBeenCalledWith(OBJ);
    expect(entraService.resolveGroupId).not.toHaveBeenCalled();
  });

  it('Entra ID: a candidate named by display name is held only when the group the name resolves to is one the account is in', async () => {
    const { service, entraService } = setup();
    // The account is in a hand-made group that shares the policy group's display name
    entraService.listUserMemberships.mockResolvedValue([membership(SALES_COPY, 'Sales Team')]);
    entraService.resolveGroupId.mockResolvedValue(SALES);

    const notHeld = await service.held('entra', identity(), [group('sales team ')], TENANT);
    expect(notHeld).toEqual({ held: [], unreadable: [] });
    expect(entraService.resolveGroupId).toHaveBeenCalledWith('sales team ');

    entraService.listUserMemberships.mockResolvedValue([membership(SALES, 'Sales Team')]);
    const held = await service.held('entra', identity(), [group('Sales Team')], TENANT);
    expect(held.held).toEqual([
      { type: 'group', targetId: 'Sales Team', nativeId: SALES, name: 'Sales Team' },
    ]);

    // A name no membership carries is not looked up at all
    entraService.resolveGroupId.mockClear();
    const other = await service.held('entra', identity(), [group('Finance')], TENANT);
    expect(other).toEqual({ held: [], unreadable: [] });
    expect(entraService.resolveGroupId).not.toHaveBeenCalled();
  });

  it('Entra ID: a name two groups share is unreadable and no finding', async () => {
    const { service, entraService } = setup();
    entraService.resolveGroupId.mockRejectedValue(
      new ConnectorException(
        'More than one Entra ID group has the display name "Sales Team"',
        HttpStatus.UNPROCESSABLE_ENTITY,
      ),
    );

    const answer = await service.held('entra', identity(), [group('Sales Team')], TENANT);

    expect(answer.held).toEqual([]);
    expect(answer.unreadable).toEqual([
      { targetId: 'Sales Team', reason: expect.stringContaining('More than one Entra ID group') },
    ]);
  });

  it('Entra ID: a directory role or administrative unit among the memberships is no group finding', async () => {
    const { service, entraService } = setup();
    entraService.listUserMemberships.mockResolvedValue([
      membership(SALES, 'Sales Team', '#microsoft.graph.directoryRole'),
      membership(SALES_COPY, 'Sales Team', '#microsoft.graph.administrativeUnit'),
    ]);

    const answer = await service.held(
      'entra',
      identity(),
      [group(SALES), group(SALES_COPY)],
      TENANT,
    );

    expect(answer).toEqual({ held: [], unreadable: [] });
  });

  it('Entra ID: reads roles and licenses only when a candidate asks for them', async () => {
    const { service, entraService } = setup();

    await service.held('entra', identity(), [group(SALES)], TENANT);
    expect(entraService.listUserRoleDefinitionIds).not.toHaveBeenCalled();
    expect(entraService.listUserDirectLicenses).not.toHaveBeenCalled();

    const answer = await service.held(
      'entra',
      identity(),
      [
        { type: 'role', targetId: HELPDESK, sourcePolicy: 'IT' },
        { type: 'role', targetId: 'Helpdesk Administrator', sourcePolicy: 'IT' },
        { type: 'license', targetId: 'ENTERPRISEPACK', sourcePolicy: 'Office' },
        { type: 'license', targetId: 'ENTERPRISEPREMIUM', sourcePolicy: 'Office' },
      ],
      TENANT,
    );

    expect(entraService.listUserMemberships).toHaveBeenCalledTimes(1);
    expect(entraService.listUserRoleDefinitionIds).toHaveBeenCalledWith(OBJ);
    expect(entraService.listUserDirectLicenses).toHaveBeenCalledWith(OBJ);
    expect(answer.held).toEqual([
      { type: 'role', targetId: HELPDESK, nativeId: HELPDESK },
      { type: 'license', targetId: 'ENTERPRISEPACK', nativeId: 'ENTERPRISEPACK' },
    ]);
  });

  it('Entra ID: a role named by role name is unreadable, never taken as not held', async () => {
    const { service } = setup();

    const answer = await service.held(
      'entra',
      identity(),
      [
        { type: 'role', targetId: 'Helpdesk Administrator', sourcePolicy: 'IT' },
        { type: 'role', targetId: HELPDESK, sourcePolicy: 'IT' },
      ],
      TENANT,
    );

    // The account holds Helpdesk Administrator (HELPDESK); the name cannot be compared with it
    expect(answer.held).toEqual([{ type: 'role', targetId: HELPDESK, nativeId: HELPDESK }]);
    expect(answer.unreadable).toEqual([
      {
        targetId: 'Helpdesk Administrator',
        reason: expect.stringContaining('role definition id'),
      },
    ]);
  });

  it('Entra ID: a license no SKU part number of the tenant names exactly is unreadable', async () => {
    const { service, entraService } = setup();

    const answer = await service.held(
      'entra',
      identity(),
      ['ENTERPRISEPACK', 'enterprisepack', E3, 'Office 365 E3'].map((targetId) => ({
        type: 'license',
        targetId,
        sourcePolicy: 'Office',
      })),
      TENANT,
    );

    expect(answer.held).toEqual([
      { type: 'license', targetId: 'ENTERPRISEPACK', nativeId: 'ENTERPRISEPACK' },
    ]);
    expect(answer.unreadable).toEqual([
      { targetId: 'enterprisepack', reason: expect.stringContaining('ENTERPRISEPACK') },
      { targetId: E3, reason: expect.stringContaining('ENTERPRISEPACK') },
      { targetId: 'Office 365 E3', reason: expect.stringContaining('SKU part number') },
    ]);
    expect(entraService.listTenantSkus).toHaveBeenCalledTimes(1);
  });

  const unknownAccount = {
    sources: [],
    profile: { email: 'nobody@acme.test' },
    provisioning: [{ targetSystem: 'entra-id', status: 'SYNCED' }],
  };
  it.each<MoverConnector>(['entra', 'ad', 'okta', 'scim'])(
    'fails when the account cannot be found and never answers an empty list for it (%s)',
    async (connector) => {
      const { service } = setup();
      const error = await service
        .held(connector, identity(unknownAccount), [group('x')], TENANT)
        .catch((e: unknown) => e);

      expect(error).toBeInstanceOf(ConnectorException);
      expect((error as ConnectorException).getStatus()).toBe(HttpStatus.UNPROCESSABLE_ENTITY);
      expect((error as Error).message).toContain('account found for the identity');
    },
  );

  it('Entra ID: a recorded id Entra ID no longer knows fails the read', async () => {
    const { service, entraService } = setup();
    entraService.checkUserExists.mockResolvedValue(null);

    await expect(service.held('entra', identity(), [group(SALES)], TENANT)).rejects.toThrow(
      'No Entra ID account found',
    );
    expect(entraService.listUserMemberships).not.toHaveBeenCalled();
  });

  it('Entra ID: without a recorded id the one account with the identifiers is read', async () => {
    const { service, entraService } = setup();
    entraService.findAccountIdByIdentifiers.mockResolvedValue(OBJ);

    const answer = await service.held('entra', identity({ sources: [] }), [group(SALES)], TENANT);

    expect(entraService.findAccountIdByIdentifiers).toHaveBeenCalledWith({
      userPrincipalName: 'ada@corp.acme.test',
      email: 'ada@acme.test',
      employeeId: undefined,
    });
    expect(answer.held.map((h) => h.nativeId)).toEqual([SALES]);
  });

  it('Entra ID: an empty membership list of an account that has vanished fails the read', async () => {
    const { service, entraService } = setup();
    entraService.listUserMemberships.mockResolvedValue([]);
    entraService.checkUserExists.mockResolvedValueOnce(OBJ).mockResolvedValueOnce(null);

    await expect(service.held('entra', identity(), [group(SALES)], TENANT)).rejects.toThrow(
      'No Entra ID account found',
    );
    expect(entraService.checkUserExists).toHaveBeenCalledTimes(2);

    // Still there: it holds nothing
    entraService.checkUserExists.mockResolvedValue(OBJ);
    await expect(service.held('entra', identity(), [group(SALES)], TENANT)).resolves.toEqual({
      held: [],
      unreadable: [],
    });
  });

  it('AD compares DNs without case and spacing', async () => {
    const { service } = setup();

    const answer = await service.held(
      'ad',
      identity(),
      [group(SALES_DN), group('CN=Engineering,OU=Groups,DC=acme,DC=test')],
      TENANT,
    );

    expect(answer.held).toEqual([
      { type: 'group', targetId: SALES_DN, nativeId: ' cn=sales , ou=groups,dc=acme,dc=test' },
    ]);
    expect(answer.unreadable).toEqual([]);
  });

  it('AD: a candidate that is no distinguished name is unreadable, never taken as not held', async () => {
    const { service } = setup();
    const guid = '<GUID=5b1e6a2c-0000-4000-8000-000000000001>';

    const answer = await service.held(
      'ad',
      identity(),
      // The account is in Sales: a policy that names it by CN or by GUID cannot be compared
      // `CN=Sales;DC=acme` (a semicolon separator) and `CN=,DC=acme` (no value) only look like
      // DNs: AD never answers them, so comparing them would read "not held"
      ['Sales', 'CN Sales', 'Sales, Finance', guid, ' ', 'CN=Sales;DC=acme', 'CN=,DC=acme'].map(
        (id) => group(id),
      ),
      TENANT,
    );

    expect(answer.held).toEqual([]);
    expect(answer.unreadable.map((u) => u.targetId)).toEqual([
      'Sales',
      'CN Sales',
      'Sales, Finance',
      guid,
      ' ',
      'CN=Sales;DC=acme',
      'CN=,DC=acme',
    ]);
    expect(answer.unreadable[0].reason).toContain('distinguished name');
  });

  it('AD: every distinguished name is compared, held or not, never unreadable', async () => {
    const { service, adService } = setup();
    const escaped = 'CN=Smith\\, Ada,OU=Groups,DC=acme,DC=test';
    adService.getUserGroupDns.mockResolvedValue([SALES_DN, escaped]);

    const candidates = [
      escaped, // an escaped comma inside a value
      'cn=sales, ou=groups, dc=acme, dc=test', // another case and spacing
      '2.5.4.3=Engineering,DC=acme,DC=test', // an attribute type given as an OID
      'CN=Ops+OU=IT,DC=acme,DC=test', // a multi-valued RDN
      'CN=Finance', // a one-RDN DN the read never returns: compared, not held
    ].map((id) => group(id));
    const answer = await service.held('ad', identity(), candidates, TENANT);

    expect(answer.unreadable).toEqual([]);
    expect(answer.held.map((h) => h.targetId)).toEqual([
      escaped,
      'cn=sales, ou=groups, dc=acme, dc=test',
    ]);
  });

  it('SCIM: compares both g.value id and g.display name on user memberships', async () => {
    const { service } = setup();

    const answer = await service.held(
      'scim',
      identity(),
      [group('grp-sales'), group('Sales'), group('grp-other')],
      TENANT,
    );

    expect(answer).toEqual({
      held: [
        { type: 'group', targetId: 'grp-sales', nativeId: 'grp-sales', name: 'Sales' },
        { type: 'group', targetId: 'Sales', nativeId: 'grp-sales', name: 'Sales' },
      ],
      unreadable: [],
    });
  });

  it('Okta: a group that is no OKTA_GROUP is a finding with a note', async () => {
    const { service } = setup();

    const answer = await service.held(
      'okta',
      identity(),
      [group(OKTA_SALES), group(OKTA_APP), group(OKTA_OTHER)],
      TENANT,
    );

    expect(answer.held).toEqual([
      { type: 'group', targetId: OKTA_SALES, nativeId: OKTA_SALES, name: 'Sales' },
      {
        type: 'group',
        targetId: OKTA_APP,
        nativeId: OKTA_APP,
        name: 'App',
        note: 'Okta lets only OKTA_GROUP members be removed through the API',
      },
    ]);
    expect(answer.unreadable).toEqual([]);
  });

  it('Okta: a candidate that is no Okta group id is unreadable, never taken as not held', async () => {
    const { service } = setup();

    const answer = await service.held(
      'okta',
      identity(),
      // The account is in Sales (OKTA_SALES): a policy that names it by name cannot be compared
      ['Sales', 'Sales Team', '00g-sales', `${OKTA_SALES}-x`, OKTA_SALES.slice(0, 19)].map((id) =>
        group(id),
      ),
      TENANT,
    );

    expect(answer.held).toEqual([]);
    expect(answer.unreadable.map((u) => u.targetId)).toEqual([
      'Sales',
      'Sales Team',
      '00g-sales',
      `${OKTA_SALES}-x`,
      OKTA_SALES.slice(0, 19),
    ]);
    expect(answer.unreadable[0].reason).toContain('Okta group id');
  });

  it('Okta: a candidate of the form of an Okta id is compared, held or not, never unreadable', async () => {
    const { service } = setup();

    const answer = await service.held(
      'okta',
      identity(),
      // Not held; another case; longer than 20; the account's group in its exact spelling
      [
        group(OKTA_OTHER),
        group(OKTA_SALES.toUpperCase()),
        group(`${OKTA_OTHER}9`),
        group(OKTA_SALES),
      ],
      TENANT,
    );

    expect(answer).toEqual({
      held: [{ type: 'group', targetId: OKTA_SALES, nativeId: OKTA_SALES, name: 'Sales' }],
      unreadable: [],
    });
  });

  it('SCIM: a nested membership is no finding', async () => {
    const { service } = setup();

    const answer = await service.held(
      'scim',
      identity(),
      [group('grp-sales'), group('grp-eng')],
      TENANT,
    );

    expect(answer.held).toEqual([
      { type: 'group', targetId: 'grp-sales', nativeId: 'grp-sales', name: 'Sales' },
    ]);
  });

  it('SCIM: a target that returns no groups on the user fails the read', async () => {
    const { service, scimService } = setup();
    scimService.getUserGroups.mockResolvedValue(undefined);

    const error = await service
      .held('scim', identity(), [group('grp-sales')], TENANT)
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(ConnectorException);
    expect((error as ConnectorException).getStatus()).toBe(HttpStatus.UNPROCESSABLE_ENTITY);
    expect((error as Error).message).toContain('returns no group memberships on the user');
  });

  it('SCIM: compares g.display case-insensitively and resolves display names when user groups omit display', async () => {
    const { service, scimService } = setup();

    const byDisplay = await service.held('scim', identity(), [group('sales')], TENANT);
    expect(byDisplay.held).toEqual([
      { type: 'group', targetId: 'sales', nativeId: 'grp-sales', name: 'Sales' },
    ]);
    expect(byDisplay.unreadable).toEqual([]);

    scimService.getUserGroups.mockResolvedValueOnce([{ value: 'grp-sales', type: 'direct' }]);
    scimService.resolveGroupIdsByDisplayName.mockResolvedValueOnce([
      { id: 'grp-sales', displayName: 'Sales' },
    ]);

    const resolved = await service.held('scim', identity(), [group('Sales')], TENANT);
    expect(resolved.held).toEqual([
      { type: 'group', targetId: 'Sales', nativeId: 'grp-sales', name: 'Sales' },
    ]);
    expect(resolved.unreadable).toEqual([]);
  });

  it('SCIM: marks candidates unreadable when user groups omit display and group lookup fails or is ambiguous', async () => {
    const { service, scimService } = setup();
    scimService.getUserGroups.mockResolvedValue([{ value: 'grp-sales', type: 'direct' }]);
    scimService.resolveGroupIdsByDisplayName.mockRejectedValueOnce(
      new Error('501 Not Implemented'),
    );

    const onError = await service.held('scim', identity(), [group('Sales')], TENANT);
    expect(onError.held).toEqual([]);
    expect(onError.unreadable).toEqual([
      { targetId: 'Sales', reason: expect.stringMatching(/display name|lookup/i) },
    ]);

    scimService.resolveGroupIdsByDisplayName.mockResolvedValueOnce([
      { id: 'grp-sales-1', displayName: 'Sales' },
      { id: 'grp-sales-2', displayName: 'Sales' },
    ]);
    const ambiguous = await service.held('scim', identity(), [group('Sales')], TENANT);
    expect(ambiguous.held).toEqual([]);
    expect(ambiguous.unreadable).toEqual([
      { targetId: 'Sales', reason: expect.stringMatching(/more than one/i) },
    ]);
  });

  it('asks no target when there is no candidate', async () => {
    const { service, entraService } = setup();

    await expect(service.held('entra', identity(), [], TENANT)).resolves.toEqual({
      held: [],
      unreadable: [],
    });
    expect(entraService.checkUserExists).not.toHaveBeenCalled();
  });
});
