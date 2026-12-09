import type { TargetStateSnapshot } from '@shared/dtos/bulk-operation.dto';
import type { StandardUserDto } from '@shared/dtos/standard-user.dto';
import type { EntraService } from '../modules/connectors/entra-connector/entra.service';
import type { EntraUserState } from '../modules/connectors/entra-connector/entra.types';
import { ENTRA_SYSTEM } from '../modules/connectors/entra-connector/entra.constants';
import type { RollbackSnapshotService } from '../modules/bulk-provisioning/rollback-snapshot.service';
import type { IdentityService } from '../modules/identity/identity.service';
import {
  liveTargetAccountId,
  provisionedSystems,
} from '../modules/identity/identity-provisioning.service';
import { getSystemType } from '@shared/utils/normalize-system-name';

export async function captureEntraPreChangeSnapshot(
  deps: {
    entraService: Pick<EntraService, 'captureUserState'>;
    identityService: Pick<IdentityService, 'findIdentityById'> | undefined;
    snapshots: Pick<RollbackSnapshotService, 'save' | 'load'>;
  },
  user: StandardUserDto,
  tenantId: string,
  snapshotKey?: string,
  identityId?: string,
): Promise<TargetStateSnapshot> {
  const identity = identityId ? await deps.identityService?.findIdentityById?.(identityId) : null;
  const recordedAccountId = identity ? liveTargetAccountId(identity, ENTRA_SYSTEM) : undefined;
  const hasProvisionedEntra =
    !!identity && provisionedSystems(identity).some((s) => getSystemType(s) === 'entra');
  const captured =
    recordedAccountId || hasProvisionedEntra
      ? await deps.entraService.captureUserState(
          user,
          undefined,
          recordedAccountId,
          hasProvisionedEntra,
        )
      : await deps.entraService.captureUserState(user);
  return snapshotKey
    ? sealEntraSnapshotOnce(deps.snapshots, captured, tenantId, snapshotKey)
    : sealEntraSnapshot(deps.snapshots, captured, tenantId);
}

export async function wasEntraAccountEnabledBefore(
  entraService: Pick<EntraService, 'checkUserExists' | 'getCredentialState'>,
  snapshots: Pick<RollbackSnapshotService, 'save' | 'load'>,
  user: StandardUserDto,
  tenantId: string,
  snapshotKey?: string,
): Promise<boolean | undefined> {
  const objectId = await entraService.checkUserExists(user.email ?? '');
  const now: EntraUserState = objectId
    ? {
        existed: true,
        objectId,
        attributes: {
          accountEnabled: (await entraService.getCredentialState(objectId)).accountEnabled,
        },
      }
    : { existed: false };
  if (!snapshotKey) return now.attributes?.accountEnabled as boolean | undefined;
  const ref = await snapshots.save(tenantId, 'entra-state', now, snapshotKey);
  const first = await snapshots.load<EntraUserState>(tenantId, 'entra-state', ref);
  return (first ?? now).attributes?.accountEnabled as boolean | undefined;
}

export async function sealEntraSnapshot(
  snapshots: Pick<RollbackSnapshotService, 'save'>,
  state: EntraUserState,
  tenantId: string,
): Promise<TargetStateSnapshot> {
  if (!state.existed) return { existed: false };
  const snapshotRef = await snapshots.save(tenantId, 'entra-attributes', state.attributes ?? {});
  return { existed: true, objectId: state.objectId, snapshotRef };
}

export async function sealEntraSnapshotOnce(
  snapshots: Pick<RollbackSnapshotService, 'save' | 'load'>,
  state: EntraUserState,
  tenantId: string,
  key: string,
): Promise<TargetStateSnapshot> {
  const snapshotRef = await snapshots.save(tenantId, 'entra-state', state, key);
  const first = await snapshots.load<EntraUserState>(tenantId, 'entra-state', snapshotRef);
  if (!first) throw new Error('The Entra snapshot taken before the change was not stored');
  if (!first.existed) return { existed: false };
  return { existed: true, objectId: first.objectId, snapshotRef, snapshotKind: 'entra-state' };
}
