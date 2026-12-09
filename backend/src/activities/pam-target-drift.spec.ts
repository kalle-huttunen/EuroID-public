import { buildTargetEnabledReader } from './pam-target-drift';
import type { SweepAdmin } from '../modules/privileged-access/pam-okta-activation';

function makeAdmin(
  provisioning: Array<{ targetSystem: string; status: string }>,
  sources: Array<{ sourceName: string; externalId: string; sourceRole?: string }>,
): SweepAdmin {
  return {
    _id: 'adm-1',
    parentIdentityId: 'parent-1',
    profile: { email: 'adm@corp.example' },
    provisioning,
    sources: sources.map((s) => ({ sourceRole: 'target', ...s })),
  } as unknown as SweepAdmin;
}

describe('buildTargetEnabledReader (FOLLOWUPS:10)', () => {
  it('detects remotely enabled accounts across Entra, AD, SCIM, and Okta while tolerating read failures', async () => {
    const warn = jest.fn();
    const reader = buildTargetEnabledReader({
      blueprintsService: {
        getLatestBlueprint: jest.fn().mockResolvedValue({
          nodes: [
            { id: 'ad', data: { type: 'ad', config: { host: 'dc.corp' } } },
            { id: 'scim', data: { type: 'scim', config: { baseUrl: 'https://scim.corp' } } },
          ],
        }),
      } as never,
      entraService: {
        getCredentialState: jest.fn().mockResolvedValue({ accountEnabled: false }),
      } as never,
      adService: {
        getCredentialState: jest.fn().mockResolvedValue({ accountEnabled: true }),
      } as never,
      scimService: {
        getUserByEmail: jest.fn().mockResolvedValue({ accountEnabled: false }),
      } as never,
      oktaService: {
        getUserStatus: jest.fn().mockRejectedValue(new Error('Okta timeout')),
      } as never,
      warn,
    })!;

    const admin = makeAdmin(
      [
        { targetSystem: 'okta', status: 'SYNCED' },
        { targetSystem: 'entra-id', status: 'SYNCED' },
        { targetSystem: 'ad', status: 'SYNCED' },
      ],
      [
        { sourceName: 'okta', externalId: '00u1' },
        { sourceName: 'entra-id', externalId: 'obj-1' },
        { sourceName: 'ad', externalId: 'CN=Adm' },
      ],
    );

    await expect(reader(admin, 'tenant-a')).resolves.toBe(true);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('Okta timeout'));
  });

  it('checks SCIM and returns false when all provisioned accounts report disabled', async () => {
    const scimGetUser = jest.fn().mockResolvedValue({ accountEnabled: false });
    const reader = buildTargetEnabledReader({
      blueprintsService: {
        getLatestBlueprint: jest.fn().mockResolvedValue({
          nodes: [{ id: 'scim', data: { type: 'scim', config: { baseUrl: 'https://scim.corp' } } }],
        }),
      } as never,
      scimService: { getUserByEmail: scimGetUser } as never,
      warn: jest.fn(),
    })!;

    const admin = makeAdmin(
      [{ targetSystem: 'scim', status: 'SYNCED' }],
      [{ sourceName: 'scim', externalId: 's-1' }],
    );

    await expect(reader(admin, 'tenant-a')).resolves.toBe(false);
    expect(scimGetUser).toHaveBeenCalledWith({ baseUrl: 'https://scim.corp' }, 'adm@corp.example');
  });
});
