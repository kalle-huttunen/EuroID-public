/**
 * Which of the given candidates an identity's account holds, for the check of a backfilled access
 * baseline (readHeldAccess on the connector's queue). Real access is the account's direct
 * memberships and assignments as the target answers them now.
 *
 * - The answer is a subset of the candidates: each candidate is looked up among what the account
 *   holds, and nothing the account holds is listed on its own, so an entitlement no active
 *   policy grants can never come back.
 * - A target that cannot be read is never taken as "holds nothing": the account is found first
 *   (MoverTargetAccounts, noAccount 422), and an empty Entra ID membership list counts only after
 *   a second checkUserExists still finds the account.
 * - Entra ID groups: an object id is compared without case. A display name counts only through
 *   the group the grant path resolves it to (resolveGroupId), so a hand-made group that shares
 *   the name is no finding; a name two groups share is unreadable.
 * - Entra ID roles (tenant-wide assignments, by role definition id) and licenses (direct
 *   assignments, by exact SKU part number) are read only when a candidate asks for them. A
 *   candidate that cannot be compared with what Graph answers (a role named by role name, a
 *   license no part number of the tenant's SKU list names exactly) is unreadable, so the
 *   baseline stays unverified (`incomplete`); it is never taken as not held.
 * - Active Directory, Okta: no connector resolves another spelling of a group (each assigns the
 *   policy's value as it stands), so a candidate is compared only when its form is that of the
 *   ids the read answers: a distinguished name in AD (isDn), an Okta object id (OKTA_ID_FORM).
 *   Any other candidate (a CN, a group name, AD's `<GUID=...>`) is unreadable.
 * - SCIM: user `groups[]` are matched by `g.value` (exact id) and case-insensitive `g.display`
 *   (display name). When any direct group lacks `display` and a candidate did not match `g.value`
 *   or `g.display`, the group's display name is resolved via `/Groups`; ambiguous matches or failed
 *   group lookups become unreadable rather than "not held".
 */
import { HttpStatus, Injectable } from '@nestjs/common';
import { ConnectorException } from '@shared/exceptions/domain-exceptions';
import { sameEntitlementName } from '@shared/utils/entitlement-delta';
import type { BaselineCandidate, HeldAccessResult } from '@shared/types/baseline-check';
import type { MoverConnector } from '@shared/types/mover';
import { ConfigActivities } from '../../activities/config.activities';
import type { AdConfig } from '../connectors/ad-connector/ad.interface';
import { isDn, sameDn } from '../connectors/ad-connector/ad-utils';
import { GUID_REGEX } from '../connectors/entra-connector/entra.constants';
import { EntraService } from '../connectors/entra-connector/entra.service';
import { OKTA_ID_FORM } from '../connectors/okta-connector/okta.constants';
import type { SCIMConnectorConfig } from '../connectors/scim-connector/scim.interface';
import { SCIMService } from '../connectors/scim-connector/scim.service';
import type { IdentityDocument } from '../identity/schemas/identity.schema';
import { MoverTargetAccounts, noAccount } from './mover-target-accounts.service';

const OKTA_GROUP = 'OKTA_GROUP';
const ENTRA_GROUP_TYPE = '#microsoft.graph.group';

type Held = HeldAccessResult['held'][number];

const sameId = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();
const groupsOf = (candidates: BaselineCandidate[]) => candidates.filter((c) => c.type === 'group');

@Injectable()
export class MoverHeldAccessService {
  constructor(
    private readonly accounts: MoverTargetAccounts,
    private readonly entraService: EntraService,
    private readonly configActivities: ConfigActivities,
    private readonly scimService: SCIMService,
  ) {}

  /** The candidates the identity's account in the connector's target holds (see the file comment). */
  async held(
    connector: MoverConnector,
    identity: IdentityDocument,
    candidates: BaselineCandidate[],
    tenantId: string,
  ): Promise<HeldAccessResult> {
    if (candidates.length === 0) return { held: [], unreadable: [] };
    switch (connector) {
      case 'entra':
        return this.heldInEntra(identity, candidates);
      case 'ad':
        return this.heldInAd(identity, candidates, tenantId);
      case 'okta':
        return this.heldInOkta(identity, candidates);
      case 'scim':
        return this.heldInScim(identity, candidates, tenantId);
    }
  }

  // --- Entra ID ---

  private async heldInEntra(
    identity: IdentityDocument,
    candidates: BaselineCandidate[],
  ): Promise<HeldAccessResult> {
    const accountId = await this.accounts.entraAccountId(identity);
    const result: HeldAccessResult = { held: [], unreadable: [] };

    const groups = groupsOf(candidates);
    if (groups.length > 0) {
      const all = await this.entraService.listUserMemberships(accountId);
      // listUserMemberships answers [] for an account Graph does not know
      if (all.length === 0 && !(await this.entraService.checkUserExists(accountId))) {
        throw noAccount('Entra ID');
      }
      const memberships = all.filter((m) => !m.odataType || m.odataType === ENTRA_GROUP_TYPE);
      for (const candidate of groups) {
        const id = candidate.targetId.trim();
        if (GUID_REGEX.test(id)) {
          const group = memberships.find((m) => sameId(m.id, id));
          if (group) result.held.push(entraGroup(candidate, group));
          continue;
        }
        const named = memberships.filter((m) => sameEntitlementName(m.displayName, id));
        if (named.length === 0) continue;
        let resolved: string | null;
        try {
          resolved = await this.entraService.resolveGroupId(candidate.targetId);
        } catch (e: unknown) {
          if (
            e instanceof ConnectorException &&
            e.getStatus() === HttpStatus.UNPROCESSABLE_ENTITY
          ) {
            result.unreadable.push({ targetId: candidate.targetId, reason: e.message });
            continue;
          }
          throw e;
        }
        const group = resolved ? named.find((m) => sameId(m.id, resolved)) : undefined;
        if (group) result.held.push(entraGroup(candidate, group));
      }
    }

    // Graph answers role definition ids: a role named any other way cannot be compared, and the
    // connector has no read that resolves a role name, so it is unreadable, never "not held"
    const [roles, unnamedRoles] = partition(
      candidates.filter((c) => c.type === 'role'),
      (c) => GUID_REGEX.test(c.targetId.trim()),
    );
    for (const candidate of unnamedRoles) {
      result.unreadable.push({ targetId: candidate.targetId, reason: ROLE_BY_NAME });
    }
    if (roles.length > 0) {
      const assigned = await this.entraService.listUserRoleDefinitionIds(accountId);
      for (const candidate of roles) {
        if (assigned.some((id) => sameId(id, candidate.targetId))) {
          result.held.push(asHeld(candidate));
        }
      }
    }

    const licenses = candidates.filter((c) => c.type === 'license');
    if (licenses.length > 0) {
      // Part numbers exactly as the license removal looks them up (findSkuId); any other
      // spelling (another case, a skuId, a product name) cannot be compared: unreadable
      const skus = await this.entraService.listTenantSkus();
      const [named, misnamed] = partition(licenses, (c) =>
        skus.some((sku) => sku.skuPartNumber === c.targetId),
      );
      for (const candidate of misnamed) {
        result.unreadable.push({
          targetId: candidate.targetId,
          reason: licenseByOtherName(candidate, skus),
        });
      }
      if (named.length > 0) {
        const direct = await this.entraService.listUserDirectLicenses(accountId);
        for (const candidate of named) {
          if (direct.includes(candidate.targetId)) result.held.push(asHeld(candidate));
        }
      }
    }
    return result;
  }

  // --- Active Directory ---

  private async heldInAd(
    identity: IdentityDocument,
    candidates: BaselineCandidate[],
    tenantId: string,
  ): Promise<HeldAccessResult> {
    const config = (await this.configActivities.getConnectorConfig(
      'ad',
      tenantId,
    )) as unknown as AdConfig | null;
    if (!config?.host) throw new ConnectorException('AD connector config not found on the canvas');
    const account = await this.accounts.adAccount(identity, config);
    // AD answers the account's groups as DNs and the connector resolves no other spelling
    const [dns, others] = partition(groupsOf(candidates), (c) => isDn(c.targetId));
    const result: HeldAccessResult = {
      held: [],
      unreadable: others.map((c) => ({ targetId: c.targetId, reason: AD_GROUP_NOT_DN })),
    };
    for (const candidate of dns) {
      const dn = account.groups.find((g) => sameDn(g, candidate.targetId));
      if (dn)
        result.held.push({ type: candidate.type, targetId: candidate.targetId, nativeId: dn });
    }
    return result;
  }

  // --- Okta ---

  private async heldInOkta(
    identity: IdentityDocument,
    candidates: BaselineCandidate[],
  ): Promise<HeldAccessResult> {
    const { groups } = await this.accounts.oktaAccount(identity);
    // Okta answers group ids and the connector resolves no group name
    const [ids, others] = partition(groupsOf(candidates), (c) => OKTA_ID_FORM.test(c.targetId));
    const result: HeldAccessResult = {
      held: [],
      unreadable: others.map((c) => ({ targetId: c.targetId, reason: OKTA_GROUP_NOT_ID })),
    };
    for (const candidate of ids) {
      const group = groups.find((g) => g.id === candidate.targetId);
      if (!group) continue;
      result.held.push({
        type: candidate.type,
        targetId: candidate.targetId,
        nativeId: group.id,
        ...(group.profile?.name ? { name: group.profile.name } : {}),
        ...(group.type && group.type !== OKTA_GROUP
          ? { note: 'Okta lets only OKTA_GROUP members be removed through the API' }
          : {}),
      });
    }
    return result;
  }

  // --- SCIM ---

  private async heldInScim(
    identity: IdentityDocument,
    candidates: BaselineCandidate[],
    tenantId: string,
  ): Promise<HeldAccessResult> {
    const config = (await this.configActivities.getConnectorConfig(
      'scim',
      tenantId,
    )) as unknown as SCIMConnectorConfig | null;
    if (!config?.baseUrl) {
      throw new ConnectorException('SCIM connector config not found on the canvas');
    }
    const { groups } = await this.accounts.scimAccount(identity, config);
    if (groups === undefined) {
      throw new ConnectorException(
        'The SCIM target returns no group memberships on the user, so what the account holds ' +
          'cannot be read',
        HttpStatus.UNPROCESSABLE_ENTITY,
      );
    }
    const result: HeldAccessResult = { held: [], unreadable: [] };
    const direct = groups.filter((g) => g.type !== 'indirect');
    const indirect = groups.filter((g) => g.type === 'indirect');
    const allDirectHaveDisplay = direct.every((g) => Boolean(g.display?.trim()));
    const lookups = new Map<string, Promise<Array<{ id: string; displayName?: string }>>>();

    const resolveName = (name: string) => {
      const key = name.trim().toLowerCase();
      let promise = lookups.get(key);
      if (!promise) {
        promise = this.scimService.resolveGroupIdsByDisplayName(config, name);
        lookups.set(key, promise);
      }
      return promise;
    };

    for (const candidate of groupsOf(candidates)) {
      const id = candidate.targetId.trim();
      const byIdDirect = direct.find((g) => g.value === id);
      if (byIdDirect) {
        result.held.push({
          type: candidate.type,
          targetId: candidate.targetId,
          nativeId: byIdDirect.value,
          ...(byIdDirect.display ? { name: byIdDirect.display } : {}),
        });
        continue;
      }
      if (indirect.some((g) => g.value === id)) continue;

      const byDisplayDirect = direct.filter((g) => sameEntitlementName(g.display, id));
      if (byDisplayDirect.length > 1) {
        result.unreadable.push({ targetId: candidate.targetId, reason: SCIM_AMBIGUOUS_GROUP });
        continue;
      }
      if (byDisplayDirect.length === 1) {
        const match = byDisplayDirect[0];
        result.held.push({
          type: candidate.type,
          targetId: candidate.targetId,
          nativeId: match.value,
          ...(match.display ? { name: match.display } : {}),
        });
        continue;
      }
      if (indirect.some((g) => sameEntitlementName(g.display, id))) continue;

      if (direct.length === 0 || allDirectHaveDisplay) continue;

      let resolved: Array<{ id: string; displayName?: string }>;
      try {
        resolved = await resolveName(id);
      } catch {
        result.unreadable.push({ targetId: candidate.targetId, reason: SCIM_LOOKUP_FAILED });
        continue;
      }
      if (resolved.length > 1) {
        result.unreadable.push({ targetId: candidate.targetId, reason: SCIM_AMBIGUOUS_GROUP });
        continue;
      }
      if (resolved.length === 1) {
        const matched = direct.find((g) => g.value === resolved[0].id);
        if (matched) {
          const display = matched.display ?? resolved[0].displayName;
          result.held.push({
            type: candidate.type,
            targetId: candidate.targetId,
            nativeId: matched.value,
            ...(display ? { name: display } : {}),
          });
        }
      }
    }
    return result;
  }
}

const ROLE_BY_NAME =
  'a directory role named by role name: Entra ID answers role definition ids and EuroID ' +
  'resolves no role name, so whether the account holds it cannot be read. Name the role by ' +
  'its role definition id in the policy.';

const AD_GROUP_NOT_DN =
  'no distinguished name: AD answers the groups an account is in as distinguished names and ' +
  'EuroID resolves no other spelling of a group, so whether the account holds it cannot be ' +
  'read. Name the group by its distinguished name in the policy.';

const OKTA_GROUP_NOT_ID =
  'no Okta group id: Okta answers the groups an account is in by group id and EuroID resolves ' +
  'no group name, so whether the account holds it cannot be read. Name the group by its Okta ' +
  'group id (00g...) in the policy.';

const SCIM_AMBIGUOUS_GROUP =
  'more than one SCIM group has this display name: whether the account holds it cannot be ' +
  'determined unambiguously. Name the group by its SCIM group id in the policy.';

const SCIM_LOOKUP_FAILED =
  'user groups on the SCIM account omit display names and the SCIM group lookup failed, so ' +
  'whether the account holds this candidate cannot be read.';

/** Why a license candidate that is no exact SKU part number of the tenant cannot be read. */
function licenseByOtherName(
  candidate: BaselineCandidate,
  skus: Array<{ skuPartNumber: string; skuId: string }>,
): string {
  const id = candidate.targetId.trim();
  const meant = skus.find((sku) => sameId(sku.skuPartNumber, id) || sameId(sku.skuId, id));
  return (
    'no SKU part number of the tenant names this license exactly, so whether the account ' +
    'holds it cannot be read' +
    (meant ? `. Name it ${meant.skuPartNumber} in the policy.` : '.')
  );
}

function partition<T>(items: T[], test: (item: T) => boolean): [T[], T[]] {
  return [items.filter(test), items.filter((item) => !test(item))];
}

/** A held candidate whose native id is the policy's own id (an Entra ID role or license). */
function asHeld(candidate: BaselineCandidate): Held {
  return { type: candidate.type, targetId: candidate.targetId, nativeId: candidate.targetId };
}

function entraGroup(
  candidate: BaselineCandidate,
  group: { id: string; displayName?: string },
): Held {
  return {
    type: candidate.type,
    targetId: candidate.targetId,
    nativeId: group.id,
    ...(group.displayName ? { name: group.displayName } : {}),
  };
}
