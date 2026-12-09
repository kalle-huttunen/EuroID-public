/**
 * The linked admin identity the admin-account-provisioning workflow provisions: its profile goes
 * to the connectors with the admin identity's id, so their provisioning events go under that id
 * and reach its timeline (2.8a: an event without an identity id has none, never an email key).
 */
import { ApplicationFailure } from '@temporalio/common';
import { PrivilegedAccessActivities } from './privileged-access.activities';
import type { PrivilegedAccessService } from '../modules/privileged-access/privileged-access.service';
import type { PamSessionStateService } from '../modules/privileged-access/pam-session-state.service';
import type { PamSessionService } from '../modules/privileged-access/pam-session.service';
import type { AuditService } from '../modules/audit/audit.service';

describe('PrivilegedAccessActivities.getOrCreateLinkedAdminIdentity', () => {
  it('returns the admin profile with the admin identity id as _id', async () => {
    const profile = { email: 'adm-ada@corp.example', firstName: 'Ada', lastName: 'Admin' };
    const adminIdentity = {
      _id: { toString: () => 'admin-1' },
      profile,
      toObject: () => ({ _id: { toString: () => 'admin-1' }, profile: { ...profile } }),
    };
    const service = {
      createLinkedAdminIdentity: jest.fn(async () => adminIdentity),
    } as unknown as PrivilegedAccessService;

    const result = await new PrivilegedAccessActivities(
      service,
      {} as PamSessionStateService,
      {} as PamSessionService,
      {} as AuditService,
    ).getOrCreateLinkedAdminIdentity('parent-1', 'TIER_1', 'tenant-a', 'wf-1');

    expect(service.createLinkedAdminIdentity).toHaveBeenCalledWith(
      'parent-1',
      'TIER_1',
      'tenant-a',
    );
    expect(result).toEqual({
      adminIdentityId: 'admin-1',
      adminEmail: 'adm-ada@corp.example',
      adminProfile: { ...profile, _id: 'admin-1' },
    });
  });
});

/**
 * Review finding 3 (2026-12-01): the role rule is enforced where the admin account is made. A
 * person-started onboarding run carries the person's roles (the workflow input), and this
 * activity refuses a tier those roles may not create by hand (admin-tier-roles.ts), so no change
 * between the check before the start and the run (an edit of the person, a policy change) can
 * get a tier past them. A run without roles (the system's, or one started before) is unchanged.
 */
describe('PrivilegedAccessActivities.getOrCreateLinkedAdminIdentity: the requester of the run', () => {
  const adminIdentity = {
    _id: { toString: () => 'admin-1' },
    profile: { email: 'adm-ada@corp.example' },
  };
  let service: { createLinkedAdminIdentity: jest.Mock };
  let audit: { log: jest.Mock };
  let activities: PrivilegedAccessActivities;

  beforeEach(() => {
    service = { createLinkedAdminIdentity: jest.fn(async () => adminIdentity) };
    audit = { log: jest.fn(async () => undefined) };
    activities = new PrivilegedAccessActivities(
      service as unknown as PrivilegedAccessService,
      {} as PamSessionStateService,
      {} as PamSessionService,
      audit as unknown as AuditService,
    );
  });

  const operator = { actor: 'ops@corp.example', roles: ['operator'] };

  it('refuses a tier the roles may not create, not retried, naming the tier and the role', async () => {
    const error = await activities
      .getOrCreateLinkedAdminIdentity('parent-1', 'TIER_0', 'tenant-a', 'wf-child', operator)
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(ApplicationFailure);
    expect((error as ApplicationFailure).nonRetryable).toBe(true);
    expect((error as ApplicationFailure).type).toBe('AdminTierNotAllowed');
    expect((error as ApplicationFailure).message).toBe(
      'TIER_0 admin account not created: the onboarding run was started by a person whose ' +
        'roles may not create it. TIER_0 admin account creation requires the super-admin role. ' +
        'A user with that role can provision it.',
    );
    expect(service.createLinkedAdminIdentity).not.toHaveBeenCalled();
  });

  it('audits the refusal once per run and tier, under the person who started the run', async () => {
    await activities
      .getOrCreateLinkedAdminIdentity('parent-1', 'TIER_1', 'tenant-a', 'wf-child', operator)
      .catch(() => undefined);

    expect(audit.log).toHaveBeenCalledTimes(1);
    expect(audit.log).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'ONBOARDING_REFUSED',
        severity: 'warning',
        actor: 'ops@corp.example',
        resourceType: 'identity',
        resourceId: 'parent-1',
        tenantId: 'tenant-a',
        // A retried activity writes no second entry
        eventId: 'onboarding-admin-tier-refused:wf-child:TIER_1',
        payload: {
          metadata: {
            identityId: 'parent-1',
            adminTier: 'TIER_1',
            requiredRoles: ['policy-admin', 'super-admin'],
            correlationId: 'wf-child',
          },
        },
      }),
    );
  });

  it('creates a tier the roles may create', async () => {
    const result = await activities.getOrCreateLinkedAdminIdentity(
      'parent-1',
      'TIER_2',
      'tenant-a',
      'wf-child',
      { actor: 'ca@corp.example', roles: ['connector-admin'] },
    );

    expect(service.createLinkedAdminIdentity).toHaveBeenCalledWith(
      'parent-1',
      'TIER_2',
      'tenant-a',
    );
    expect(result.adminIdentityId).toBe('admin-1');
    expect(audit.log).not.toHaveBeenCalled();
  });

  it('creates every tier for a run without a requester (the system, or a run started before)', async () => {
    await activities.getOrCreateLinkedAdminIdentity('parent-1', 'TIER_0', 'tenant-a');

    expect(service.createLinkedAdminIdentity).toHaveBeenCalledWith(
      'parent-1',
      'TIER_0',
      'tenant-a',
    );
    expect(audit.log).not.toHaveBeenCalled();
  });
});
