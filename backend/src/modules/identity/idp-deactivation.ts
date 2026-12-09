/**
 * An identity provider's deactivation of a person through inbound SCIM, read from the identity
 * document: pure functions, no I/O. The leavers module asks them before it raises, approves or
 * starts the offboarding of an IdP deactivation (modules/leavers/docs/ARCHITECTURE.md).
 */
import { UserStatus } from '@shared/dtos/standard-user.dto';
import { SCIM_ACTIVE_STATUSES } from '@shared/scim';

/** The identity fields these rules read (a lean document or a projection of one). */
export interface IdpStatusFields {
  profile?: { status?: unknown } | null;
  controls?: { isLoginDisabled?: boolean } | null;
  metadata?: { statusUnderKillSwitch?: string | null } | null;
}

/**
 * The status the identity holds: while the kill switch is on, the one it keeps for when it is
 * turned off (metadata.statusUnderKillSwitch; undefined when none is on record), else the stored
 * profile status.
 */
export function heldStatusOf(identity: IdpStatusFields): string | undefined {
  if (identity.controls?.isLoginDisabled === true) {
    return identity.metadata?.statusUnderKillSwitch ?? undefined;
  }
  const status = identity.profile?.status;
  return typeof status === 'string' ? status : undefined;
}

/** True when the status the identity holds is one SCIM shows as active (ACTIVE, PENDING). */
export function activeForIdp(identity: IdpStatusFields): boolean {
  const held = heldStatusOf(identity);
  return held !== undefined && SCIM_ACTIVE_STATUSES.includes(held);
}

/** The projection that reads the fields of IdpStatusFields. */
export const IDP_STATUS_PROJECTION =
  'profile.status controls.isLoginDisabled metadata.statusUnderKillSwitch';

/** The SCIM operation that deactivated a person. */
export type IdpOperation = 'delete' | 'patch' | 'put';

/**
 * metadata.idpDeactivation: a deactivation by the identity provider whose leaver signal is
 * owed. Stored with the status in one write; the leavers module clears it once settled.
 */
export interface IdpDeactivationMark {
  at: Date;
  operation: IdpOperation;
}

/** The identity document an update is about to save (a hydrated Mongoose document). */
export type IdpMarkTarget = IdpStatusFields & {
  /** Set on a linked admin identity (PAM): the person it belongs to. */
  parentIdentityId?: string | null;
  metadata?: IdpStatusFields['metadata'] & { idpDeactivation?: unknown };
  set(path: string, value: unknown): unknown;
};

/**
 * Sets the marker on `doc` when an update the identity provider sent (`operation`) deactivates
 * the person: the update sets INACTIVE, and the status the identity holds until now is one SCIM
 * shows as active. Under the kill switch with no held status on record (identities suspended
 * before 2026-11-25) it counts as a deactivation: an approver decides. Call it before the kill
 * switch replaces the held status.
 *
 * An update the identity provider sent that makes the person active for it again (ACTIVE,
 * PENDING) clears a marker still stored: the deactivation it recorded is over, and a marker left
 * on the identity would let a later INACTIVE from any other path (the console, a reconciliation)
 * be raised as this old deactivation. The next deactivation stores a new marker with its own
 * time, so its leaver event has a new key.
 *
 * A linked admin identity (PAM, `parentIdentityId`) gets no marker: SCIM lists it like any user,
 * but the leaver flow is for people. An admin account is offboarded with its person (the
 * offboarding workflow offboards the person's admin accounts first) or on the privileged access
 * pages; an approval would otherwise start a second offboarding path for it.
 */
export function noteIdpDeactivation(
  doc: IdpMarkTarget,
  nextStatus: unknown,
  operation: IdpOperation | undefined,
  now: Date = new Date(),
): void {
  if (!operation) return;
  if (typeof nextStatus === 'string' && SCIM_ACTIVE_STATUSES.includes(nextStatus)) {
    // set() on the subpath: metadata is Mixed, so a plain delete would not be saved
    if (doc.metadata?.idpDeactivation) doc.set('metadata.idpDeactivation', undefined);
    return;
  }
  if (nextStatus !== UserStatus.INACTIVE || doc.parentIdentityId) return;
  const held = heldStatusOf(doc);
  const wasActive =
    held === undefined
      ? doc.controls?.isLoginDisabled === true
      : SCIM_ACTIVE_STATUSES.includes(held);
  if (!wasActive) return;
  const mark: IdpDeactivationMark = { at: now, operation };
  // set() on the subpath: metadata is Mixed, so a plain assignment would not be saved
  doc.set('metadata.idpDeactivation', mark);
}
