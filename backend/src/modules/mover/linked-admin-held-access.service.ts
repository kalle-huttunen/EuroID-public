/**
 * What one linked admin account holds in one target, listed in full: the account's direct
 * memberships and assignments as the target answers them at the time of the read. Read by the
 * overview of a person's admin side (LinkedAdminAccessOverviewService) for the Access tab and
 * for access review activation.
 *
 * - The canvas first: a system that is not an active target on the canvas, or whose canvas
 *   cannot be read, is unreadable before any call. The removal's fallback to the tenant's installed Entra ID config is not used here,
 *   since it could answer for another directory than the one the account was provisioned in.
 * - The account is the one privileged access finds: in Entra ID the removal's own lookup
 *   (LinkedAdminAccessService.entraAccount), in AD, Okta and SCIM MoverTargetAccounts.
 * - Entra ID: groups and administrative units from memberOf, and the tenant-wide role
 *   assignments by role definition id, each once (the form the role removal takes). memberOf's
 *   directory role entries are left out: the assignments answer the same roles.
 * - `no-account` only for a positive "not found": Graph 404 for the recorded id and for the UPN,
 *   or TargetAccountGoneException from AD or Okta. Everything else is `unreadable`, never an
 *   account that holds nothing; one without an answer (the timeout, a retryable status) carries
 *   `transport`. Reasons are masked with maskPersonalData.
 * - Each read ends after PAM_ADMIN_ACCESS_READ_TIMEOUT_MS. The connector call is not aborted:
 *   it ends by the connector's own timeout and its answer is dropped.
 *
 * It writes nothing and asks every connector about the admin identity only.
 */
import { Inject, Injectable } from '@nestjs/common';
import { pamConfig, type PamConfig } from '@infrastructure/config/pam.config';
import type {
  AdminHeldEntitlement,
  AdminHeldKind,
  AdminHeldRead,
} from '@shared/types/linked-admin-access';
import type { MoverConnector } from '@shared/types/mover';
import { withTimeout } from '@shared/utils/with-timeout';
import { ConfigActivities } from '../../activities/config.activities';
import {
  httpStatusOf,
  isRetryableStatus,
  maskPersonalData,
} from '../../activities/deprovision-failure';
import type { AdConfig } from '../connectors/ad-connector/ad.interface';
import type { EntraConfig } from '../connectors/entra-connector/entra.interface';
import { EntraService } from '../connectors/entra-connector/entra.service';
import type { SCIMConnectorConfig } from '../connectors/scim-connector/scim.interface';
import type { IdentityDocument } from '../identity/schemas/identity.schema';
import { accountGoneReason, LinkedAdminAccessService } from './linked-admin-access.service';
import { MoverTargetAccounts, TargetAccountGoneException } from './mover-target-accounts.service';

const SYSTEM_NAMES: Record<MoverConnector, string> = {
  entra: 'Entra ID',
  ad: 'Active Directory',
  okta: 'Okta',
  scim: 'SCIM',
};

const ENTRA_KINDS: Record<string, AdminHeldKind> = {
  '#microsoft.graph.group': 'group',
  '#microsoft.graph.administrativeUnit': 'administrative-unit',
};
const OKTA_GROUP = 'OKTA_GROUP';

/** The canvas config a connector reads on; Okta reads its own and needs only the system. */
type Canvas = { entra: EntraConfig; ad: AdConfig; scim: SCIMConnectorConfig; okta: true };

@Injectable()
export class LinkedAdminHeldAccessService {
  constructor(
    private readonly removal: LinkedAdminAccessService,
    private readonly accounts: MoverTargetAccounts,
    private readonly entraService: EntraService,
    private readonly configActivities: ConfigActivities,
    @Inject(pamConfig.KEY) private readonly pamConf: PamConfig,
  ) {}

  /** What the admin identity's account in the connector's target holds (see the file comment). */
  async read(
    connector: MoverConnector,
    admin: IdentityDocument,
    tenantId: string,
  ): Promise<AdminHeldRead> {
    const name = SYSTEM_NAMES[connector];
    let canvas: Canvas[MoverConnector] | null;
    try {
      canvas = await this.canvas(connector, tenantId);
    } catch (e: unknown) {
      // A canvas that cannot be read is this system's read failing, not the whole overview's
      return failure(name, e);
    }
    if (!canvas) {
      return {
        outcome: 'unreadable',
        reason: `${name} is not an active target on the canvas, so the admin account there was not read.`,
      };
    }
    // The read's own failure is settled here, so a rejection of the race is the timeout alone
    const settled = this.readIn(connector, admin, canvas).then(
      (value) => ({ value }),
      (error: unknown) => ({ error }),
    );
    const ms = this.pamConf.adminAccessReadTimeoutMs;
    let result: { value: AdminHeldRead } | { error: unknown };
    try {
      result = await withTimeout(settled, ms, 'timeout');
    } catch {
      const seconds = Math.round(ms / 100) / 10;
      return {
        outcome: 'unreadable',
        reason: `${name} did not answer within ${seconds} seconds.`,
        transport: true,
      };
    }
    if ('value' in result) return result.value;
    return failure(name, result.error);
  }

  private async canvas(
    connector: MoverConnector,
    tenantId: string,
  ): Promise<Canvas[MoverConnector] | null> {
    switch (connector) {
      case 'entra': {
        const config = await this.configActivities.getConnectorConfig('entra-id', tenantId);
        return config ? (config as unknown as EntraConfig) : null;
      }
      case 'ad': {
        const config = await this.configActivities.getConnectorConfig('ad', tenantId);
        return config?.host ? (config as unknown as AdConfig) : null;
      }
      case 'scim': {
        const config = await this.configActivities.getConnectorConfig('scim', tenantId);
        return config?.baseUrl ? (config as unknown as SCIMConnectorConfig) : null;
      }
      case 'okta':
        return (await this.configActivities.getActiveTargetSystems(tenantId)).includes('okta')
          ? true
          : null;
    }
  }

  private async readIn(
    connector: MoverConnector,
    admin: IdentityDocument,
    canvas: Canvas[MoverConnector],
  ): Promise<AdminHeldRead> {
    try {
      switch (connector) {
        case 'entra':
          return await this.readEntra(admin, canvas as EntraConfig);
        case 'ad': {
          const account = await this.accounts.adAccount(admin, canvas as AdConfig);
          return {
            outcome: 'read',
            accountId: account.dn,
            held: account.groups.map((dn) => ({ kind: 'group', nativeId: dn })),
          };
        }
        case 'okta':
          return await this.readOkta(admin);
        case 'scim':
          return await this.readScim(admin, canvas as SCIMConnectorConfig);
      }
    } catch (e: unknown) {
      if (e instanceof TargetAccountGoneException) {
        return { outcome: 'no-account', reason: accountGoneReason(SYSTEM_NAMES[connector]) };
      }
      throw e;
    }
  }

  private async readEntra(admin: IdentityDocument, config: EntraConfig): Promise<AdminHeldRead> {
    const accountId = await this.removal.entraAccount(admin, config);
    if (!accountId) return { outcome: 'no-account', reason: accountGoneReason('Entra ID') };
    const memberships = await this.entraService.listUserMemberships(accountId, config);
    const roles = await this.entraService.listUserRoleDefinitionIds(accountId, config);
    const held: AdminHeldEntitlement[] = [];
    for (const m of memberships) {
      // One without @odata.type is read as a group, as the review's own read does
      const kind = m.odataType ? ENTRA_KINDS[m.odataType] : 'group';
      if (!kind) continue;
      held.push({ kind, nativeId: m.id, ...(m.displayName ? { name: m.displayName } : {}) });
    }
    for (const roleId of new Set(roles)) held.push({ kind: 'directory-role', nativeId: roleId });
    return { outcome: 'read', accountId, held };
  }

  private async readOkta(admin: IdentityDocument): Promise<AdminHeldRead> {
    const { userId, groups } = await this.accounts.oktaAccount(admin);
    return {
      outcome: 'read',
      accountId: userId,
      held: groups
        .filter((g) => g.type !== 'BUILT_IN') // "Everyone": every user is a member
        .map((g) => ({
          kind:
            !g.type || g.type === OKTA_GROUP
              ? 'group'
              : g.type === 'APP_GROUP'
                ? 'app-group'
                : 'other-group',
          nativeId: g.id,
          ...(g.profile?.name ? { name: g.profile.name } : {}),
        })),
    };
  }

  private async readScim(
    admin: IdentityDocument,
    config: SCIMConnectorConfig,
  ): Promise<AdminHeldRead> {
    const { userId, groups } = await this.accounts.scimAccount(admin, config);
    if (groups === undefined) {
      return {
        outcome: 'unreadable',
        reason:
          'The SCIM target returns no group memberships on the user, so what the admin account ' +
          'holds there cannot be read.',
      };
    }
    return {
      outcome: 'read',
      accountId: userId,
      held: groups.map((g) => ({
        kind: g.type === 'indirect' ? 'indirect-group' : 'group',
        nativeId: g.value,
        ...(g.display ? { name: g.display } : {}),
      })),
    };
  }
}

/** A read that failed: unreadable, with `transport` when the target gave no answer. */
function failure(system: string, error: unknown): AdminHeldRead {
  const message = error instanceof Error ? error.message : String(error);
  const reason = maskPersonalData(`${system} could not be read: ${message}`);
  return isRetryableStatus(httpStatusOf(error))
    ? { outcome: 'unreadable', reason, transport: true }
    : { outcome: 'unreadable', reason };
}
