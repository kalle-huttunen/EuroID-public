/**
 * Which revoked review entitlements EuroID removes through a connector, and which it records
 * as manual action: a membership kind EuroID cannot remove must never be reported as revoked.
 */
import { adminReviewType } from '@shared/utils/admin-review-types';
import type { AdminHeldKind } from '@shared/types/linked-admin-access';
import {
  REVIEW_ENTITLEMENT_TYPES,
  routeRevocation,
  summarizeRevocations,
} from './review-revocation';

const ADMIN_KINDS: AdminHeldKind[] = [
  'group',
  'directory-role',
  'administrative-unit',
  'app-group',
  'other-group',
  'indirect-group',
];

describe('routeRevocation', () => {
  it.each([
    ['entra-id', 'group', 'entra'],
    ['entra', 'Group', 'entra'], // items from the pre-patch gatherer and legacy spelling
    ['ad', 'group', 'ad'],
    ['active-directory', 'group', 'ad'],
    ['okta', 'group', 'okta'],
    ['scim', 'group', 'scim'],
  ])('removes a %s %s membership through %s', (system, type, connector) => {
    expect(routeRevocation({ system, type })).toEqual({ connector });
  });

  it.each([
    ['entra-id', 'directory-role', /directory role/],
    ['entra-id', 'administrative-unit', /administrative unit/],
    ['okta', 'app-group', /APP_GROUP/],
    ['okta', 'other-group', /OKTA_GROUP/],
    ['scim', 'indirect-group', /Nested membership/],
    ['euroid-scim', 'license', /SCIM token scope/],
    ['euroid-admin', 'group', /admin role/],
  ])('records %s %s as manual action with what to do', (system, type, reason) => {
    const route = routeRevocation({ system, type });
    expect(route).toEqual({ manual: expect.stringMatching(reason) });
  });

  it('records any other system or kind as manual action naming both', () => {
    expect(routeRevocation({ system: 'github', type: 'team' })).toEqual({
      manual: expect.stringContaining('"team" access in "github"'),
    });
    expect(routeRevocation({ system: 'ad', type: 'license' })).toEqual({
      manual: expect.stringContaining('"license" access in "ad"'),
    });
  });

  it.each(['github', 'servicenow', 'file-outbound', 'custom-crm'])(
    'removes an account item in %s as an account in runs that revoke accounts',
    (system) => {
      expect(routeRevocation({ system, type: 'account' }, { accounts: true })).toEqual({
        account: true,
      });
    },
  );

  it('records an account item as manual action in runs from before account revocation', () => {
    expect(routeRevocation({ system: 'github', type: 'account' })).toEqual({
      manual: expect.stringContaining('"account" access in "github"'),
    });
  });

  it('never removes an account in a target whose memberships are reviewed', () => {
    // Entra ID, AD, Okta and SCIM are reviewed per membership: an account item there is not
    // generated, and one found is not a reason to delete the user
    for (const system of ['entra-id', 'ad', 'okta', 'scim']) {
      expect(routeRevocation({ system, type: 'account' }, { accounts: true })).toEqual({
        manual: expect.any(String),
      });
    }
  });
});

describe('routeRevocation of a linked admin account (admin- types)', () => {
  const OLD_BUILD_MANUAL = /removes no access of a linked admin account/;

  it("routes an admin account's group, and its Entra ID directory role, to the connector as an admin task when the run removes them", () => {
    for (const [system, connector] of [
      ['entra-id', 'entra'],
      ['ad', 'ad'],
      ['okta', 'okta'],
      ['scim', 'scim'],
    ]) {
      expect(routeRevocation({ system, type: 'admin-group' }, { adminAccess: true })).toEqual({
        connector,
        admin: true,
      });
    }
    expect(
      routeRevocation({ system: 'entra-id', type: 'admin-directory-role' }, { adminAccess: true }),
    ).toEqual({ connector: 'entra', admin: true });
  });

  it('records them as manual action in a run without the patch', () => {
    for (const type of ['admin-group', 'admin-directory-role']) {
      expect(routeRevocation({ system: 'entra-id', type }, { accounts: true })).toEqual({
        manual: expect.stringMatching(OLD_BUILD_MANUAL),
      });
    }
  });

  it('keeps an administrative unit, an app group and a nested group of an admin account as manual action with the text of their kind', () => {
    expect(
      routeRevocation(
        { system: 'entra-id', type: 'admin-administrative-unit' },
        { adminAccess: true },
      ),
    ).toEqual({ manual: expect.stringMatching(/administrative unit/) });
    expect(
      routeRevocation({ system: 'okta', type: 'admin-app-group' }, { adminAccess: true }),
    ).toEqual({ manual: expect.stringMatching(/APP_GROUP/) });
    expect(
      routeRevocation({ system: 'scim', type: 'admin-indirect-group' }, { adminAccess: true }),
    ).toEqual({ manual: expect.stringMatching(/Nested membership/) });
    // A directory role outside Entra ID has no removal
    expect(
      routeRevocation({ system: 'ad', type: 'admin-directory-role' }, { adminAccess: true }),
    ).toEqual({ manual: expect.any(String) });
  });

  it('never routes an admin type to the plain connector route or to the account removal', () => {
    for (const kind of ADMIN_KINDS) {
      for (const system of ['entra-id', 'ad', 'okta', 'scim', 'github']) {
        for (const options of [{}, { accounts: true }, { accounts: true, adminAccess: true }]) {
          const route = routeRevocation({ system, type: adminReviewType(kind) }, options);
          expect(route).not.toHaveProperty('account');
          if ('connector' in route)
            expect(route).toEqual({ connector: route.connector, admin: true });
        }
      }
    }
  });

  it('no admin type is one a build from before this plan acts on', () => {
    // The types a080eb9a's routeRevocation routes (review-revocation.ts:102-103 at a080eb9a):
    // 'group' to the connector and 'account' to the account removal; every other type is manual
    const routedByOldBuild = ['group', 'account'];
    for (const kind of ADMIN_KINDS) {
      expect(routedByOldBuild).not.toContain(adminReviewType(kind));
    }
    for (const type of Object.values(REVIEW_ENTITLEMENT_TYPES)) {
      expect(type.startsWith('admin-')).toBe(false);
    }
  });
});

describe('summarizeRevocations', () => {
  it('counts each outcome over every entitlement', () => {
    expect(
      summarizeRevocations([
        {
          entitlements: [
            { revocation: { outcome: 'removed' } },
            { revocation: { outcome: 'failed' } },
          ],
        },
        { entitlements: [{ revocation: { outcome: 'already-gone' } }] },
        { entitlements: [{ revocation: { outcome: 'manual-action-needed' } }, {}] },
        { entitlements: [{ revocation: { outcome: 'removed' } }] },
      ]),
    ).toEqual({ removed: 2, alreadyGone: 1, manualActionNeeded: 1, failed: 1 });
  });

  it('is null when nothing was revoked, so a campaign without revocations shows no counts', () => {
    expect(summarizeRevocations([{ entitlements: [{}] }, {}])).toBeNull();
  });
});
