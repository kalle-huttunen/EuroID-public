/**
 * What the console's identity writes refuse before they write.
 * - A record of an HR source (POST /identity): it reconciles as HR (it overwrites, can be the
 *   primary contract, and no mastery check applies), so only the HR sync writes one.
 * - The admin account pair (POST /identity, PATCH /identity/:id, POST /bulk-provisioning/start):
 *   a linked admin identity is one PrivilegedAccessService creates, `employmentType:
 *   ADMIN_ACCOUNT` from the source `euroid-pam` (isLinkedAdminIdentity). The console names
 *   neither that source nor the type, and never changes an identity's type to or from it, so it
 *   cannot make an identity into an admin account outside the tier rule of
 *   POST /privileged-access/:parentId/admin-accounts. The privileged access module's own writes
 *   do not come through here. Decided 2026-12-01 (review finding 2).
 */
import { BadRequestException } from '@nestjs/common';
import { EmploymentType, type StandardUserDto } from '@shared/dtos/standard-user.dto';
import { PAM_SOURCE_SYSTEM } from '@shared/utils/linked-admin-profile';
import { toSourceName } from '@shared/utils/source-name';
import type { IdentityService } from './identity.service';

const VIA_PRIVILEGED_ACCESS =
  'Admin accounts are created through privileged access ' +
  '(POST /privileged-access/:parentId/admin-accounts)';

/** The 400 of PATCH /identity/:id for the admin account pair, as the OpenAPI spec documents it. */
export const ADMIN_EDIT_400 =
  'Also when the body names sourceSystem euroid-pam or changes employmentType to or from ' +
  'ADMIN_ACCOUNT: admin accounts are created through privileged access.';

/**
 * Why the user may not be written from the console (it names the source `euroid-pam` in any
 * spelling the Hub stores as that source, or the admin account type), else null.
 */
export function adminAccountFieldRefusal(user: {
  sourceSystem?: unknown;
  employmentType?: unknown;
}): string | null {
  if (typeof user.sourceSystem === 'string' && namesPamSource(user.sourceSystem)) {
    return `${VIA_PRIVILEGED_ACCESS}: sourceSystem "${PAM_SOURCE_SYSTEM}" is reserved for them.`;
  }
  if (user.employmentType === EmploymentType.ADMIN_ACCOUNT) {
    return `${VIA_PRIVILEGED_ACCESS}: employmentType ${EmploymentType.ADMIN_ACCOUNT} is reserved for them.`;
  }
  return null;
}

/** Message used when a console write attempts to create or bulk-push an HR source record. */
export function hrSourceRefusalMessage(sourceSystem: string): string {
  return (
    `sourceSystem "${sourceSystem}" is an HR source of this tenant: its records come ` +
    'from the HR sync only. Name another source system (Manual-Test, for example).'
  );
}

/** Throws 400 when the body names an HR source of the tenant or the admin account pair. */
export async function refuseConsoleCreate(
  identityService: Pick<IdentityService, 'isHrSource'>,
  dto: StandardUserDto,
): Promise<void> {
  const reserved = adminAccountFieldRefusal(dto);
  if (reserved) throw new BadRequestException(reserved);
  if (await identityService.isHrSource(dto.sourceSystem)) {
    throw new BadRequestException(hrSourceRefusalMessage(dto.sourceSystem));
  }
}

/**
 * Throws 400 when an edit names the source `euroid-pam` or changes the identity's type to or from
 * the admin account type. An unchanged type passes (the identity page sends only what changed;
 * an API client may send the stored value back). An identity that is not found is left to the
 * update (404).
 */
export async function refuseConsoleEdit(
  identityService: Pick<IdentityService, 'findById'>,
  id: string,
  body: { sourceSystem?: unknown; employmentType?: unknown },
): Promise<void> {
  if (typeof body.sourceSystem === 'string' && namesPamSource(body.sourceSystem)) {
    throw new BadRequestException(adminAccountFieldRefusal({ sourceSystem: body.sourceSystem }));
  }
  if (!('employmentType' in body)) return;
  const current = (await identityService.findById(id)) as { employmentType?: unknown } | null;
  if (!current || current.employmentType === body.employmentType) return;
  const admin = EmploymentType.ADMIN_ACCOUNT;
  if (current.employmentType === admin || body.employmentType === admin) {
    throw new BadRequestException(
      `${VIA_PRIVILEGED_ACCESS}: an identity's employmentType is not changed to or from ` +
        `${admin} here.`,
    );
  }
}

function namesPamSource(sourceSystem: string): boolean {
  return toSourceName(sourceSystem.trim()) === PAM_SOURCE_SYSTEM;
}
