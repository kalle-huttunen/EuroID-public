/**
 * Which account in a target is the identity's, for the mover's change (MoverTargetAccessService)
 * and for the read of what an account holds (MoverHeldAccessService): the account record
 * onboarding wrote back, else the identifiers provisioning used. Read only: nothing is recorded
 * on the identity. An account that cannot be found throws noAccount (422, not retried), never
 * "no memberships".
 */
import { HttpStatus, Injectable } from '@nestjs/common';
import { ConnectorException } from '@shared/exceptions/domain-exceptions';
import { getSystemType, normalizeSystemName } from '@shared/utils/normalize-system-name';
import type { MoverConnector } from '@shared/types/mover';
import { AdService } from '../connectors/ad-connector/ad.service';
import type { AdConfig } from '../connectors/ad-connector/ad.interface';
import { ENTRA_SYSTEM } from '../connectors/entra-connector/entra.constants';
import { AmbiguousAccountException } from '../connectors/entra-connector/entra-discovery.service';
import { EntraService } from '../connectors/entra-connector/entra.service';
import { OktaService } from '../connectors/okta-connector/okta.service';
import { SCIMService } from '../connectors/scim-connector/scim.service';
import type { SCIMConnectorConfig } from '../connectors/scim-connector/scim.interface';
import { liveTargetAccountId, provisionedSystems } from '../identity/identity-provisioning.service';
import type { IdentityDocument } from '../identity/schemas/identity.schema';

/** Source names of the account records onboarding writes back, per connector (normalised). */
export const ACCOUNT_SOURCE_NAMES: Record<MoverConnector, string[]> = {
  entra: ['entra', 'entraid'],
  ad: ['ad', 'activedirectory'],
  okta: ['okta'],
  scim: ['scim'],
};

/** The identity's account id in the target: the externalId of its target account record. */
export function storedAccountId(identity: IdentityDocument, connector: MoverConnector) {
  const names = ACCOUNT_SOURCE_NAMES[connector];
  return (identity.sources ?? []).find(
    (s) =>
      s.sourceRole === 'target' &&
      !!s.externalId &&
      names.includes(normalizeSystemName(s.sourceName)),
  )?.externalId;
}

/**
 * noAccount when the target gave a positive answer that the account does not exist: every lookup
 * the path makes answered "not found", and the lookup by email (the UPN EuroID provisioned with)
 * was one of them. Thrown by adAccount (no entry under the recorded DN and none with the email)
 * and oktaAccount (404 for the recorded id, where one is recorded, and for the login). A lookup
 * that failed any other way, or one that could not be asked, never throws it. The status and the
 * message are noAccount's, so the person's own path sees what it saw before; a linked admin
 * account's removal (LinkedAdminAccessService) reads it as an account that is gone.
 */
export class TargetAccountGoneException extends ConnectorException {}

/** `gone`: the target answered that the account does not exist (TargetAccountGoneException). */
export function noAccount(system: string, gone = false): ConnectorException {
  const message =
    `No ${system} account found for the identity: no account id is recorded (or it no longer ` +
    'exists) and no account has the identifiers EuroID provisioned with. Check the account ' +
    'in the target; the access change was not applied there.';
  return gone
    ? new TargetAccountGoneException(message, HttpStatus.UNPROCESSABLE_ENTITY)
    : new ConnectorException(message, HttpStatus.UNPROCESSABLE_ENTITY);
}

type OktaGroups = NonNullable<Awaited<ReturnType<OktaService['listUserGroups']>>>;
type ScimGroups = Awaited<ReturnType<SCIMService['getUserGroups']>>;

@Injectable()
export class MoverTargetAccounts {
  constructor(
    private readonly entraService: EntraService,
    private readonly adService: AdService,
    private readonly oktaService: OktaService,
    private readonly scimService: SCIMService,
  ) {}

  /**
   * The object id of the identity's Entra ID account: its recorded id (liveTargetAccountId)
   * while Entra ID still knows it, else, only when its provisioning entry says it has an Entra ID
   * account (provisionedSystems), the one account with the profile's UPN, email or employee id
   * (findAccountIdByIdentifiers). No match, two matches (AmbiguousAccountException) or a recorded
   * id Entra ID no longer knows throw noAccount. Records nothing on the identity.
   */
  async entraAccountId(identity: IdentityDocument): Promise<string> {
    const recordedId = liveTargetAccountId(identity, ENTRA_SYSTEM);
    if (recordedId) {
      const found = await this.entraService.checkUserExists(recordedId);
      if (!found) throw noAccount('Entra ID');
      return found;
    }
    const provisioned = provisionedSystems(identity).some(
      (system) => getSystemType(system) === 'entra',
    );
    const profile = (identity.profile ?? {}) as {
      userPrincipalName?: string;
      email?: string;
      employeeId?: string;
    };
    const identifiers = {
      userPrincipalName: profile.userPrincipalName,
      email: profile.email,
      employeeId: profile.employeeId,
    };
    if (!provisioned || !Object.values(identifiers).some((v) => v?.trim())) {
      throw noAccount('Entra ID');
    }
    let found: string | null;
    try {
      found = await this.entraService.findAccountIdByIdentifiers(identifiers);
    } catch (e: unknown) {
      if (e instanceof AmbiguousAccountException) throw noAccount('Entra ID');
      throw e;
    }
    if (!found) throw noAccount('Entra ID');
    return found;
  }

  /** The DN of the identity's AD account and its direct groups: stored DN, else mail/UPN. */
  async adAccount(
    identity: IdentityDocument,
    config: AdConfig,
  ): Promise<{ dn: string; groups: string[] }> {
    const storedDn = storedAccountId(identity, 'ad');
    if (storedDn) {
      const groups = await this.adService.getUserGroupDns(config, storedDn);
      if (groups) return { dn: storedDn, groups };
    }
    const email = identity.profile?.email;
    const found = email ? await this.adService.getUserByEmail(config, email) : null;
    const groups = found?.id ? await this.adService.getUserGroupDns(config, found.id) : null;
    // Gone only when the read by the recorded DN (which proves the config resolves) and the
    // search by email both found no entry: getUserByEmail also answers null for a config it
    // cannot resolve
    if (!found?.id || !groups) throw noAccount('AD', !!storedDn && !!email && found === null);
    return { dn: found.id, groups };
  }

  /** The identity's Okta user id and its groups: stored id, else login = email. */
  async oktaAccount(identity: IdentityDocument): Promise<{ userId: string; groups: OktaGroups }> {
    const stored = storedAccountId(identity, 'okta');
    let userId = stored;
    let groups = stored ? await this.oktaService.listUserGroups(stored) : null;
    const email = identity.profile?.email;
    if (!groups && email) {
      // No stored id, or Okta no longer knows it: provisioning sets login = email
      userId = (await this.oktaService.findUserIdByLogin(email)) ?? undefined;
      groups = userId ? await this.oktaService.listUserGroups(userId) : null;
    }
    // Gone when the lookup by login was made and answered 404 (after a 404 for the stored id)
    if (!userId || !groups) throw noAccount('Okta', !!email && !userId);
    return { userId, groups };
  }

  /**
   * The identity's SCIM user id and its groups (`undefined`: the target does not return
   * memberships on the user): stored id, else the identifiers provisioning used.
   */
  async scimAccount(
    identity: IdentityDocument,
    config: SCIMConnectorConfig,
  ): Promise<{ userId: string; groups: Exclude<ScimGroups, null> }> {
    const stored = storedAccountId(identity, 'scim');
    let userId = stored;
    let groups = stored ? await this.scimService.getUserGroups(config, stored) : null;
    const email = identity.profile?.email;
    if (groups === null) {
      // No stored id, or the target no longer knows it: the identifiers provisioning used
      const upn = identity.profile?.userPrincipalName;
      userId =
        (await this.scimService.findUserIdByIdentifiers(config, {
          userNames: [upn, email].filter((v): v is string => !!v),
          emails: email ? [email] : [],
        })) ?? undefined;
      groups = userId ? await this.scimService.getUserGroups(config, userId) : null;
    }
    if (!userId || groups === null) throw noAccount('SCIM');
    return { userId, groups };
  }
}
