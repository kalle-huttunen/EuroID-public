/**
 * The review entitlement types of what a linked admin account holds, and which of them EuroID
 * removes through privileged access (pure). An access review stores an admin account's
 * entitlement under `admin-<kind>`: a build from before these types routes only `group` and
 * `account` and records any other type as manual action, so it can change no admin account
 * through a review. The overview of a person's admin side, the route decision of a revoke and
 * the removal activity all ask adminRemovalType, so they cannot drift apart.
 */
import { MOVER_OPERATION_TYPES, moverConnectorOf } from './entitlement-delta';
import type { AdminHeldKind } from '../types/linked-admin-access';

const PREFIX = 'admin-';

const KINDS: readonly AdminHeldKind[] = [
  'group',
  'directory-role',
  'administrative-unit',
  'app-group',
  'other-group',
  'indirect-group',
];

/** The review entitlement type of an admin account's entitlement of this kind. */
export function adminReviewType(kind: AdminHeldKind): string {
  return `${PREFIX}${kind}`;
}

/** The kind of an admin review type; null for every other string. */
export function adminKindOf(type: string): AdminHeldKind | null {
  const value = String(type ?? '')
    .trim()
    .toLowerCase();
  if (!value.startsWith(PREFIX)) return null;
  const kind = value.slice(PREFIX.length) as AdminHeldKind;
  return KINDS.includes(kind) ? kind : null;
}

/**
 * The operation type privileged access removes an entitlement of this kind in this system with:
 * `group` where the system's connector changes groups, `role` for a directory role where it
 * changes roles (Entra ID). Null for everything else.
 */
export function adminRemovalType(system: string, kind: string): 'group' | 'role' | null {
  const connector = moverConnectorOf(String(system ?? ''));
  if (!connector) return null;
  const types = MOVER_OPERATION_TYPES[connector];
  if (kind === 'group' && types.includes('group')) return 'group';
  if (kind === 'directory-role' && types.includes('role')) return 'role';
  return null;
}
