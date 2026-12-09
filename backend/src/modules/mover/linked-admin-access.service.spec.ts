/**
 * Removing privileged access from one linked admin account (LinkedAdminAccessService), against
 * mocked connectors: removals only, entitlements only, on the admin identity's own account; Entra
 * ID through the entitlement-only path on the canvas config; an account counts as gone only when
 * the target answered "not found" to every lookup, the one by the admin UPN among them.
 */
import { HttpStatus } from '@nestjs/common';
import { ApplicationFailure } from '@temporalio/common';
import { ConnectorException } from '@shared/exceptions/domain-exceptions';
import type { MoverAccessOperation, MoverAdminAccessTask } from '@shared/types/mover';
import type { ConfigActivities } from '../../activities/config.activities';
import type { EntraService } from '../connectors/entra-connector/entra.service';
import type { IdentityService } from '../identity/identity.service';
import type { IdentityDocument } from '../identity/schemas/identity.schema';
import type { MoverTargetAccessService } from './mover-target-access.service';
import { noAccount, TargetAccountGoneException } from './mover-target-accounts.service';
import { accountGoneReason, LinkedAdminAccessService } from './linked-admin-access.service';

const TENANT = 'tenant-a';
const ADMIN_ID = '65a1b2c3d4e5f60718293a4b';
const PERSON_ID = '65a1b2c3d4e5f60718293a40';
const UPN = 'adm-ada@acme.test';
const ENTRA_CONFIG = { tenantId: 'entra-tenant', clientId: 'c' };

const remove = (targetId: string, type = 'group'): MoverAccessOperation => ({
  type,
  action: 'remove',
  targetId,
});

const task = (
  connector: MoverAdminAccessTask['connector'],
  operations: MoverAccessOperation[] = [remove('Finance Admins')],
): MoverAdminAccessTask => ({
  identityId: PERSON_ID,
  adminIdentityId: ADMIN_ID,
  connector,
  operations,
});

function admin(overrides: Record<string, unknown> = {}): IdentityDocument {
  return {
    _id: ADMIN_ID,
    tenantId: TENANT,
    parentIdentityId: PERSON_ID,
    adminTier: 'TIER_1',
    profile: { email: UPN, userPrincipalName: UPN, employmentType: 'ADMIN_ACCOUNT' },
    sources: [{ sourceName: 'entra-id', externalId: 'obj-1', sourceRole: 'target' }],
    provisioning: [{ targetSystem: 'entra-id', status: 'SYNCED', provisionedAt: new Date() }],
    ...overrides,
  } as unknown as IdentityDocument;
}

/** The person (the task's identity) and the entries of its linkedAdminAccounts. */
function person(entries: Array<{ identityId: string; adminTier: string }> = []): IdentityDocument {
  return {
    _id: PERSON_ID,
    tenantId: TENANT,
    profile: { email: 'ada@acme.test' },
    linkedAdminAccounts: entries.map((e) => ({ ...e, status: 'PENDING' })),
  } as unknown as IdentityDocument;
}

function setup(
  found: IdentityDocument | null = admin(),
  parent: IdentityDocument | null = person(),
) {
  const identityService = {
    findIdentityById: jest.fn(async (id: string) =>
      id === ADMIN_ID ? found : id === PERSON_ID ? parent : null,
    ),
  };
  const configActivities = { getConnectorConfig: jest.fn(async () => ENTRA_CONFIG) };
  const entraService = {
    checkUserExists: jest.fn(
      async (id: string) => (id === 'obj-1' ? 'obj-1' : null) as string | null,
    ),
    changeEntitlements: jest.fn(
      async (_id: string, intent: { operations: MoverAccessOperation[] }) =>
        intent.operations.map((op) => ({ ...op, outcome: 'applied' as const })),
    ),
    provisionUserToEntra: jest.fn(),
  };
  const targets = { apply: jest.fn(async () => ({ changed: 1, unchanged: 0 })) };
  const service = new LinkedAdminAccessService(
    identityService as unknown as IdentityService,
    configActivities as unknown as ConfigActivities,
    entraService as unknown as EntraService,
    targets as unknown as MoverTargetAccessService,
  );
  return { service, identityService, configActivities, entraService, targets };
}

describe('LinkedAdminAccessService.remove', () => {
  it('refuses a task that holds an add before it reads anything', async () => {
    const { service, identityService, entraService, targets } = setup();
    const withAdd = task('entra', [
      remove('Finance Admins'),
      { type: 'group', action: 'add', targetId: 'Eng Admins' },
    ]);

    const error = await service.remove(withAdd, TENANT).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(ConnectorException);
    expect((error as ConnectorException).getStatus()).toBe(HttpStatus.UNPROCESSABLE_ENTITY);
    expect((error as Error).message).toBe('A mover run grants no privileged access.');
    expect(identityService.findIdentityById).not.toHaveBeenCalled();
    expect(entraService.checkUserExists).not.toHaveBeenCalled();
    expect(targets.apply).not.toHaveBeenCalled();
  });

  it('refuses an identity that is deleted, that names another parent, or that names none', async () => {
    const refused = `Identity ${ADMIN_ID} is not a live linked admin account of identity ${PERSON_ID}.`;
    for (const found of [
      null, // deleted: the live read finds nothing
      admin({ parentIdentityId: 'person-2' }),
      admin({ parentIdentityId: undefined }),
      admin({ tenantId: 'tenant-b' }),
    ]) {
      const { service, identityService, entraService, targets } = setup(found);
      const error = await service.remove(task('ad'), TENANT).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(ConnectorException);
      expect((error as ConnectorException).getStatus()).toBe(HttpStatus.UNPROCESSABLE_ENTITY);
      expect((error as Error).message).toBe(refused);
      expect(identityService.findIdentityById).toHaveBeenCalledWith(ADMIN_ID);
      expect(entraService.changeEntitlements).not.toHaveBeenCalled();
      expect(targets.apply).not.toHaveBeenCalled();
    }
  });

  // Onboarding grants to the admin identity an entry of the person names, also without the
  // identity's own parent link (data that did not come through createLinkedAdminIdentity)
  it("accepts an admin identity without parentIdentityId that the person's linkedAdminAccounts entry names", async () => {
    const found = admin({ parentIdentityId: undefined, adminTier: undefined });
    const { service, identityService, targets } = setup(
      found,
      person([{ identityId: ADMIN_ID, adminTier: 'TIER_1' }]),
    );

    const result = await service.remove(task('ad'), TENANT, 'corr-1');

    expect(result).toEqual({ changed: 1, unchanged: 0 });
    expect(identityService.findIdentityById).toHaveBeenCalledWith(PERSON_ID);
    expect(targets.apply).toHaveBeenCalledWith(
      'ad',
      found,
      [remove('Finance Admins')],
      TENANT,
      'corr-1',
    );
  });

  it('refuses an admin identity no entry of the person names, one whose parent is someone else, and one that is no admin account', async () => {
    const refused = `Identity ${ADMIN_ID} is not a live linked admin account of identity ${PERSON_ID}.`;
    const named = person([{ identityId: ADMIN_ID, adminTier: 'TIER_1' }]);
    for (const [found, parent] of [
      // No parent link, and the person's entries name another identity
      [
        admin({ parentIdentityId: undefined }),
        person([{ identityId: '65a1b2c3d4e5f60718293a99', adminTier: 'TIER_1' }]),
      ],
      // No parent link, and the person is gone or of another tenant
      [admin({ parentIdentityId: undefined }), null],
      [
        admin({ parentIdentityId: undefined }),
        { ...named, tenantId: 'tenant-b' } as unknown as IdentityDocument,
      ],
      // The parent is someone else, whatever the person's entry says
      [admin({ parentIdentityId: '65a1b2c3d4e5f60718293a41' }), named],
      // The person's entry names an identity that is no admin account
      [admin({ parentIdentityId: undefined, profile: { email: UPN } }), named],
      [admin({ profile: { email: UPN, employmentType: 'FTE' } }), named],
    ] as Array<[IdentityDocument, IdentityDocument | null]>) {
      const { service, entraService, targets } = setup(found, parent);
      const error = await service.remove(task('ad'), TENANT).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(ConnectorException);
      expect((error as ConnectorException).getStatus()).toBe(HttpStatus.UNPROCESSABLE_ENTITY);
      expect((error as Error).message).toBe(refused);
      expect(entraService.checkUserExists).not.toHaveBeenCalled();
      expect(targets.apply).not.toHaveBeenCalled();
    }
  });

  it('Entra ID: removes through changeEntitlements on the recorded object id with the canvas config, and never through the provisioning path', async () => {
    const { service, configActivities, entraService, targets } = setup();
    entraService.changeEntitlements.mockResolvedValueOnce([
      { ...remove('Finance Admins'), outcome: 'applied' },
      { ...remove('role-ga', 'role'), outcome: 'unchanged' },
    ] as never);
    const operations = [remove('Finance Admins'), remove('role-ga', 'role')];

    const result = await service.remove(task('entra', operations), TENANT);

    expect(result).toEqual({ changed: 1, unchanged: 1 });
    expect(configActivities.getConnectorConfig).toHaveBeenCalledWith('entra-id', TENANT);
    expect(entraService.checkUserExists).toHaveBeenCalledWith('obj-1', ENTRA_CONFIG);
    expect(entraService.changeEntitlements).toHaveBeenCalledWith(
      'obj-1',
      { operations },
      ENTRA_CONFIG,
    );
    expect(targets.apply).not.toHaveBeenCalled();
    expect(entraService.provisionUserToEntra).not.toHaveBeenCalled();
  });

  it('Entra ID: leaves the recorded id of a deprovisioned entry unused and finds the account by the admin UPN', async () => {
    const { service, entraService } = setup(
      admin({ provisioning: [{ targetSystem: 'entra-id', status: 'DEPROVISIONED' }] }),
    );
    entraService.checkUserExists.mockImplementation(async (id: string) =>
      id === UPN ? 'obj-2' : 'obj-1',
    );

    await service.remove(task('entra'), TENANT);

    expect(entraService.checkUserExists).toHaveBeenCalledTimes(1);
    expect(entraService.checkUserExists).toHaveBeenCalledWith(UPN, ENTRA_CONFIG);
    expect(entraService.changeEntitlements).toHaveBeenCalledWith(
      'obj-2',
      expect.anything(),
      ENTRA_CONFIG,
    );
  });

  it('Entra ID: finds the account by the admin UPN when no object id is recorded, and when Entra ID no longer knows the recorded one', async () => {
    const noId = setup(admin({ sources: [] }));
    noId.entraService.checkUserExists.mockImplementation(async (id: string) =>
      id === UPN ? 'obj-2' : null,
    );
    await noId.service.remove(task('entra'), TENANT);
    expect(noId.entraService.checkUserExists.mock.calls.map((c) => c[0])).toEqual([UPN]);
    expect(noId.entraService.changeEntitlements.mock.calls[0][0]).toBe('obj-2');

    const unknownId = setup(
      admin({ sources: [{ sourceName: 'entra-id', externalId: 'obj-old', sourceRole: 'target' }] }),
    );
    unknownId.entraService.checkUserExists.mockImplementation(async (id: string) =>
      id === UPN ? 'obj-2' : null,
    );
    await unknownId.service.remove(task('entra'), TENANT);
    expect(unknownId.entraService.checkUserExists.mock.calls.map((c) => c[0])).toEqual([
      'obj-old',
      UPN,
    ]);
    expect(unknownId.entraService.changeEntitlements.mock.calls[0][0]).toBe('obj-2');
  });

  it('Entra ID: an account Graph answers 404 for by the recorded id and by the UPN is reported as gone, and nothing is changed', async () => {
    const { service, entraService } = setup(
      admin({ sources: [{ sourceName: 'entra-id', externalId: 'obj-old', sourceRole: 'target' }] }),
    );
    entraService.checkUserExists.mockResolvedValue(null);

    const result = await service.remove(task('entra'), TENANT);

    expect(result).toEqual({
      changed: 0,
      unchanged: 0,
      accountGone: accountGoneReason('Entra ID'),
    });
    expect(result.accountGone).not.toContain('@');
    expect(entraService.checkUserExists.mock.calls.map((c) => c[0])).toEqual(['obj-old', UPN]);
    expect(entraService.changeEntitlements).not.toHaveBeenCalled();
  });

  it.each([
    ['a 403', new ConnectorException('Insufficient privileges', HttpStatus.FORBIDDEN)],
    ['a 500', new ConnectorException('Graph error', HttpStatus.INTERNAL_SERVER_ERROR)],
    [
      'a timeout',
      Object.assign(new Error('timeout of 30000ms exceeded'), { code: 'ECONNABORTED' }),
    ],
    ['no answer', Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' })],
  ])(
    'Entra ID: a lookup that fails any other way is a failure, never a missing account (%s)',
    async (_name, failure) => {
      // By the recorded id
      const recorded = setup();
      recorded.entraService.checkUserExists.mockRejectedValue(failure);
      await expect(recorded.service.remove(task('entra'), TENANT)).rejects.toBe(failure);
      expect(recorded.entraService.changeEntitlements).not.toHaveBeenCalled();

      // By the UPN, after Entra ID no longer knew the recorded id
      const byUpn = setup();
      byUpn.entraService.checkUserExists.mockImplementation(async (id: string) => {
        if (id === UPN) throw failure;
        return null;
      });
      await expect(byUpn.service.remove(task('entra'), TENANT)).rejects.toBe(failure);
      expect(byUpn.entraService.changeEntitlements).not.toHaveBeenCalled();
    },
  );

  it('Entra ID: an admin identity without a UPN whose recorded id is unknown is a failure', async () => {
    const { service, entraService } = setup(
      admin({ profile: { employmentType: 'ADMIN_ACCOUNT' } }),
    );
    entraService.checkUserExists.mockResolvedValue(null);

    const error = await service.remove(task('entra'), TENANT).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(ConnectorException);
    expect(error).not.toBeInstanceOf(TargetAccountGoneException);
    expect((error as ConnectorException).getStatus()).toBe(HttpStatus.UNPROCESSABLE_ENTITY);
    expect((error as Error).message).toBe(
      'The admin identity has no UPN to look its Entra ID account up by.',
    );
    expect(entraService.changeEntitlements).not.toHaveBeenCalled();
  });

  it('Entra ID: a change Graph refuses fails with its reason after the other changes were made', async () => {
    const { service, entraService } = setup();
    const operations = [remove('Finance Admins'), remove('role-ga', 'role')];
    entraService.changeEntitlements.mockResolvedValueOnce([
      { ...operations[0], outcome: 'applied' },
      {
        ...operations[1],
        outcome: 'failed',
        status: 403,
        reason: 'Insufficient privileges to complete the operation',
      },
    ] as never);

    const error = await service.remove(task('entra', operations), TENANT).catch((e: unknown) => e);

    expect(entraService.changeEntitlements).toHaveBeenCalledWith(
      'obj-1',
      { operations },
      ENTRA_CONFIG,
    );
    expect(error).toBeInstanceOf(ApplicationFailure);
    expect((error as ApplicationFailure).nonRetryable).toBe(true);
    expect((error as Error).message).toContain('1 of 2 changes failed');
    expect((error as Error).message).toContain(
      'remove role role-ga: Insufficient privileges to complete the operation',
    );
  });

  it('AD, Okta and SCIM: the removals go to MoverTargetAccessService.apply with the admin identity', async () => {
    const found = admin();
    const { service, targets, entraService } = setup(found);

    for (const connector of ['ad', 'okta', 'scim'] as const) {
      const result = await service.remove(task(connector), TENANT, 'corr-1');
      expect(result).toEqual({ changed: 1, unchanged: 0 });
      expect(targets.apply).toHaveBeenLastCalledWith(
        connector,
        found,
        [remove('Finance Admins')],
        TENANT,
        'corr-1',
      );
    }
    expect(entraService.changeEntitlements).not.toHaveBeenCalled();
  });

  it('AD and Okta: an account the target answers it does not have is reported as gone', async () => {
    const { service, targets } = setup();

    targets.apply.mockRejectedValueOnce(noAccount('AD', true));
    expect(await service.remove(task('ad'), TENANT)).toEqual({
      changed: 0,
      unchanged: 0,
      accountGone: accountGoneReason('Active Directory'),
    });
    targets.apply.mockRejectedValueOnce(noAccount('Okta', true));
    expect(await service.remove(task('okta'), TENANT)).toEqual({
      changed: 0,
      unchanged: 0,
      accountGone: accountGoneReason('Okta'),
    });
    expect(accountGoneReason('Okta')).toBe(
      'Okta answers that no account exists for this admin identity: asked by its recorded ' +
        'account id, where one is recorded, and by its UPN. Nothing is left to remove there. ' +
        "The admin identity's provisioning entry for the system still names an account: check " +
        'the target, and offboard the admin identity when the account is gone for good.',
    );
  });

  it('any other failure of apply is thrown on, the plain 422 of a missing SCIM account among them', async () => {
    const { service, targets } = setup();
    const missingScim = noAccount('SCIM');
    const serverError = new ConnectorException('LDAP unavailable', HttpStatus.BAD_GATEWAY);

    targets.apply.mockRejectedValueOnce(missingScim);
    await expect(service.remove(task('scim'), TENANT)).rejects.toBe(missingScim);
    targets.apply.mockRejectedValueOnce(serverError);
    await expect(service.remove(task('ad'), TENANT)).rejects.toBe(serverError);
    targets.apply.mockRejectedValueOnce(noAccount('AD'));
    await expect(service.remove(task('ad'), TENANT)).rejects.toBeInstanceOf(ConnectorException);
  });
});
