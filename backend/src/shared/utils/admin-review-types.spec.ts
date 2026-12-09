import { adminKindOf, adminRemovalType, adminReviewType } from './admin-review-types';
import type { AdminHeldKind } from '../types/linked-admin-access';

const KINDS: AdminHeldKind[] = [
  'group',
  'directory-role',
  'administrative-unit',
  'app-group',
  'other-group',
  'indirect-group',
];

describe('admin review types', () => {
  it('a group is removable in all four systems, a directory role in Entra ID alone, nothing else anywhere', () => {
    for (const system of ['entra-id', 'ad', 'okta', 'scim']) {
      expect(adminRemovalType(system, 'group')).toBe('group');
    }
    expect(adminRemovalType('entra-id', 'directory-role')).toBe('role');
    for (const system of ['ad', 'okta', 'scim', 'github', 'servicenow']) {
      expect(adminRemovalType(system, 'directory-role')).toBeNull();
    }
    for (const kind of ['administrative-unit', 'app-group', 'other-group', 'indirect-group']) {
      for (const system of ['entra-id', 'ad', 'okta', 'scim']) {
        expect(adminRemovalType(system, kind)).toBeNull();
      }
    }
    expect(adminRemovalType('github', 'group')).toBeNull();
  });

  it('an admin type maps back to its kind, and no other string does', () => {
    for (const kind of KINDS) {
      expect(adminReviewType(kind)).toBe(`admin-${kind}`);
      expect(adminKindOf(adminReviewType(kind))).toBe(kind);
    }
    for (const type of [
      ...KINDS,
      'account',
      'admin-',
      'admin-license',
      'role',
      '',
      'xadmin-group',
    ]) {
      expect(adminKindOf(type)).toBeNull();
    }
  });
});
