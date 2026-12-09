/**
 * Removes privileged access from one linked admin account in one target: the removals a mover run
 * planned (LinkedAdminChangeService, linkedAdminSteps), on the account of the admin identity the
 * task names (removeLinkedAdminAccess on the connector's queue).
 *
 * Entitlements only. It creates no account, writes no attribute, enables and disables nothing and
 * writes no provisioning status on the admin identity: sessions and offboarding read those
 * entries. A task that holds an `add` is refused before any read (a mover run grants no
 * privileged access). The admin identity must be live, in the task's tenant, an ADMIN_ACCOUNT and
 * linked to the run's person (isLinkedAdminOf): by its own parentIdentityId, or, without one, by an
 * entry of the person's linkedAdminAccounts, the link onboarding grants by. One whose
 * parentIdentityId names someone else is refused whatever an entry says.
 * - Entra ID: EntraService.changeEntitlements on the canvas node's config (the one the admin
 *   account was provisioned on), never the provisioning path, which would also write the
 *   account's attributes and with them its enabled state. The account is the recorded live
 *   object id while Entra ID knows it, else the account with the admin UPN.
 * - Active Directory, Okta, SCIM: MoverTargetAccessService.apply with the admin identity, which
 *   finds its account as it finds the person's.
 *
 * An account the target says it does not have: the target answered "not found" to every lookup
 * the path makes, the one by the admin UPN among them (Entra ID: 404 for the recorded id where one
 * is recorded and for the UPN; AD and Okta: TargetAccountGoneException). Nothing is left to remove
 * there, so the answer carries `accountGone` and is no failure. A transport error, a timeout, a
 * refusal or a lookup that could not be asked is thrown on; a missing SCIM account always fails,
 * since its lookup cannot tell "no such user" apart from a server that ignores the filter.
 */
import { HttpStatus, Injectable } from '@nestjs/common';
import { isValidObjectId } from 'mongoose';
import { ConnectorException } from '@shared/exceptions/domain-exceptions';
import { ENTRA_CHANGES_FAILED } from '@shared/types/entra-provisioning';
import type {
  MoverAdminAccessResult,
  MoverAdminAccessTask,
  MoverConnector,
} from '@shared/types/mover';
import { ConfigActivities } from '../../activities/config.activities';
import { changesFailedMessage, changesFailure } from '../../activities/target-changes-failure';
import { ENTRA_SYSTEM } from '../connectors/entra-connector/entra.constants';
import type {
  EntraConfig,
  ProvisioningIntent,
} from '../connectors/entra-connector/entra.interface';
import { EntraService } from '../connectors/entra-connector/entra.service';
import { liveTargetAccountId } from '../identity/identity-provisioning.service';
import { IdentityService } from '../identity/identity.service';
import { isLinkedAdminOf } from '../identity/linked-admin-identities';
import type { IdentityDocument } from '../identity/schemas/identity.schema';
import { MoverTargetAccessService } from './mover-target-access.service';
import { TargetAccountGoneException } from './mover-target-accounts.service';

const SYSTEM_NAMES: Record<MoverConnector, string> = {
  entra: 'Entra ID',
  ad: 'Active Directory',
  okta: 'Okta',
  scim: 'SCIM',
};

/** The reason an account the target no longer has is reported with (no address in it). */
export function accountGoneReason(system: string): string {
  return (
    `${system} answers that no account exists for this admin identity: asked by its recorded ` +
    'account id, where one is recorded, and by its UPN. Nothing is left to remove there. ' +
    "The admin identity's provisioning entry for the system still names an account: check " +
    'the target, and offboard the admin identity when the account is gone for good.'
  );
}

const refused = (message: string) =>
  new ConnectorException(message, HttpStatus.UNPROCESSABLE_ENTITY);

@Injectable()
export class LinkedAdminAccessService {
  constructor(
    private readonly identityService: IdentityService,
    private readonly configActivities: ConfigActivities,
    private readonly entraService: EntraService,
    private readonly targets: MoverTargetAccessService,
  ) {}

  /** Remove the task's entitlements from the admin identity's account (see the file comment). */
  async remove(
    task: MoverAdminAccessTask,
    tenantId: string,
    correlationId?: string,
  ): Promise<MoverAdminAccessResult> {
    if (task.operations.some((op) => op.action !== 'remove')) {
      throw refused('A mover run grants no privileged access.');
    }
    const admin = isValidObjectId(task.adminIdentityId)
      ? await this.identityService.findIdentityById(task.adminIdentityId)
      : null;
    // The live read takes the tenant from the activity's context; one of another tenant is refused
    if (
      !admin ||
      admin.tenantId !== tenantId ||
      !(await this.linkedToPerson(admin, task, tenantId))
    ) {
      throw refused(
        `Identity ${task.adminIdentityId} is not a live linked admin account of identity ` +
          `${task.identityId}.`,
      );
    }
    if (task.connector === 'entra') return this.removeInEntra(admin, task, tenantId);
    try {
      return await this.targets.apply(
        task.connector,
        admin,
        task.operations,
        tenantId,
        correlationId,
      );
    } catch (e: unknown) {
      if (e instanceof TargetAccountGoneException) {
        return {
          changed: 0,
          unchanged: 0,
          accountGone: accountGoneReason(SYSTEM_NAMES[task.connector]),
        };
      }
      throw e;
    }
  }

  /** isLinkedAdminOf, with the person's entries read from the person only when needed. */
  private async linkedToPerson(
    admin: IdentityDocument,
    task: MoverAdminAccessTask,
    tenantId: string,
  ): Promise<boolean> {
    if (admin.parentIdentityId || !isValidObjectId(task.identityId)) {
      return isLinkedAdminOf(admin, task.identityId, []);
    }
    // The live read takes the tenant from the activity's context, as the admin identity's
    const person = await this.identityService.findIdentityById(task.identityId);
    return (
      !!person &&
      person.tenantId === tenantId &&
      isLinkedAdminOf(admin, task.identityId, person.linkedAdminAccounts)
    );
  }

  /**
   * The object id of the admin identity's Entra ID account on `config`: its recorded live object
   * id while Entra ID knows it, else the account with the admin UPN. Null when Graph answered 404
   * for both (an account Entra ID positively does not have); every other failure is thrown, and
   * an admin identity without a UPN is refused. The removal and the read of what the account
   * holds (LinkedAdminHeldAccessService) find the account the same way.
   */
  async entraAccount(
    admin: IdentityDocument,
    config: EntraConfig | undefined,
  ): Promise<string | null> {
    // checkUserExists answers null for a 404 alone and throws every other failure
    const recordedId = liveTargetAccountId(admin, ENTRA_SYSTEM);
    const objectId = recordedId
      ? await this.entraService.checkUserExists(recordedId, config)
      : null;
    if (objectId) return objectId;
    const upn = admin.profile?.email;
    if (!upn) throw refused('The admin identity has no UPN to look its Entra ID account up by.');
    return this.entraService.checkUserExists(upn, config);
  }

  private async removeInEntra(
    admin: IdentityDocument,
    task: MoverAdminAccessTask,
    tenantId: string,
  ): Promise<MoverAdminAccessResult> {
    const config =
      ((await this.configActivities.getConnectorConfig(
        'entra-id',
        tenantId,
      )) as unknown as EntraConfig | null) ?? undefined;
    const objectId = await this.entraAccount(admin, config);
    if (!objectId) {
      return { changed: 0, unchanged: 0, accountGone: accountGoneReason('Entra ID') };
    }
    const operations = task.operations as ProvisioningIntent['operations'];
    const results = await this.entraService.changeEntitlements(objectId, { operations }, config);
    const failed = results.filter((op) => op.outcome === 'failed');
    if (failed.length > 0) {
      const message = changesFailedMessage(ENTRA_SYSTEM, results.length, failed);
      throw changesFailure(ENTRA_SYSTEM, message, failed, ENTRA_CHANGES_FAILED);
    }
    return {
      changed: results.filter((op) => op.outcome === 'applied').length,
      unchanged: results.filter((op) => op.outcome === 'unchanged').length,
    };
  }
}
