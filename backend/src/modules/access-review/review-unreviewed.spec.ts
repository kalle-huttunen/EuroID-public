/**
 * The campaign's entry for admin-side entitlements no qualified reviewer could be assigned to:
 * one per person, admin identity and system, saying how many entitlements were left out.
 */
import { UndecidableAdminAccess } from './review-unreviewed';
import type { ReviewEntitlement } from './schemas/review-item.schema';

const ent = (name: string, system = 'entra-id'): ReviewEntitlement => ({
  system,
  type: 'admin-group',
  name,
  policyManaged: false,
  adminIdentityId: 'adm-1',
  adminTier: 'TIER_0',
});

describe('UndecidableAdminAccess', () => {
  it('says one entitlement in the singular and more in the plural, per system', () => {
    const undecidable = new UndecidableAdminAccess();
    undecidable.add('ada', ent('Global Administrators'));
    undecidable.add('ada', ent('Domain Admins', 'ad'));
    undecidable.add('ada', ent('Enterprise Admins', 'ad'));

    expect(undecidable.list()).toEqual([
      {
        identityId: 'ada',
        adminIdentityId: 'adm-1',
        adminTier: 'TIER_0',
        system: 'entra-id',
        reason:
          'No reviewer whose role may create TIER_0 could be assigned: 1 entitlement was not put ' +
          'up for review.',
      },
      {
        identityId: 'ada',
        adminIdentityId: 'adm-1',
        adminTier: 'TIER_0',
        system: 'ad',
        reason:
          'No reviewer whose role may create TIER_0 could be assigned: 2 entitlements were not ' +
          'put up for review.',
      },
    ]);
  });
});
