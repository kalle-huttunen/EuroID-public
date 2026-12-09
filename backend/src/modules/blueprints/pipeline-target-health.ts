import { catalogSystemName } from '@shared/utils/normalize-system-name';
import { coerceAdConfig, coerceScimConfig } from '../connectors/connector-health-checks';
import type { EntraConfig } from '../connectors/entra-connector/entra.interface';
import type { EntraActivities } from '../../activities/entra.activities';
import type { AdActivities } from '../../activities/ad.activities';
import type { ScimActivities } from '../../activities/scim.activities';
import type { OktaActivities } from '../../activities/okta.activities';
import type { GitHubActivities } from '../../activities/github.activities';
import type { ServiceNowActivities } from '../../activities/servicenow.activities';
import type { NoAccountTargetActivities } from '../../activities/no-account-target.activities';
import type { OktaConfig } from '../connectors/okta-connector/okta.interface';
import type { BlueprintsService } from './blueprints.service';
import type { CorrelationConfigRegistry } from '../correlation-config/correlation-config.registry';

export interface TargetHealthDeps {
  blueprintsService: Pick<BlueprintsService, 'getNodeConfig'>;
  registry: Pick<CorrelationConfigRegistry, 'getConnectorProvider'>;
  entraActivities: Pick<EntraActivities, 'checkEntraHealth'>;
  adActivities: Pick<AdActivities, 'checkAdHealth'>;
  scimActivities?: Pick<ScimActivities, 'checkScimHealth'>;
  oktaActivities?: Pick<OktaActivities, 'checkOktaHealth'>;
  githubActivities?: Pick<GitHubActivities, 'checkGitHubHealth'>;
  serviceNowActivities?: Pick<ServiceNowActivities, 'checkServiceNowHealth'>;
  noAccountTargetActivities?: Pick<
    NoAccountTargetActivities,
    'checkDiscordWebhookHealth' | 'checkGoogleSheetsHealth' | 'checkFileOutboundHealth'
  >;
}

const KNOWN_TARGET_IDS = [
  'entra-id',
  'scim',
  'okta',
  'servicenow',
  'github',
  'google-sheets',
  'discord-webhook',
  'file-outbound',
] as const;

/** Normalizes a canvas target node's connector id without substring false positives like "datadog" -> "ad". */
export function resolveTargetConnectorId(node: { id: string; data?: { type?: string } }): string {
  const raw = node.data?.type?.trim();
  if (raw) {
    const normalized = catalogSystemName(raw).toLowerCase();
    if (
      normalized === 'microsoft entra id' ||
      normalized === 'azure' ||
      normalized === 'azure-ad'
    ) {
      return 'entra-id';
    }
    return normalized;
  }
  const idLower = node.id.toLowerCase();
  for (const candidate of KNOWN_TARGET_IDS) {
    if (idLower === candidate || idLower.startsWith(`${candidate}-`)) return candidate;
  }
  if (idLower.includes('entra') || idLower.includes('azure')) return 'entra-id';
  if (/^ad([-_]|$)/.test(idLower) || idLower.includes('active-directory')) return 'ad';
  return idLower;
}

/** Runs real health/config readiness for all target connector types. */
export async function checkSingleTargetConnectorHealth(
  deps: TargetHealthDeps,
  connectorId: string,
  nodeId: string,
  tenantId: string,
): Promise<boolean> {
  const nodeCfg = (await deps.blueprintsService.getNodeConfig(nodeId))?.config as
    | Record<string, string>
    | undefined;
  const hasNodeCfg = Boolean(nodeCfg && Object.keys(nodeCfg).length > 0);
  const installedCfg = async (name: string) =>
    (
      await deps.registry
        .getConnectorProvider()
        ?.getConfig(name)
        .catch(() => null)
    )?.config;

  if (connectorId === 'entra-id') {
    return deps.entraActivities.checkEntraHealth(
      hasNodeCfg ? (nodeCfg as unknown as EntraConfig) : undefined,
      tenantId,
    );
  }
  if (connectorId === 'ad') {
    return deps.adActivities.checkAdHealth(
      hasNodeCfg ? coerceAdConfig(nodeCfg!) : undefined,
      tenantId,
    );
  }
  if (connectorId === 'scim') {
    const rawCfg = hasNodeCfg ? nodeCfg! : ((await installedCfg('scim')) ?? {});
    if (!deps.scimActivities) return Object.keys(rawCfg).length > 0;
    const scimConfig = coerceScimConfig(rawCfg);
    if (!scimConfig) return false;
    return (await deps.scimActivities.checkScimHealth(scimConfig, tenantId)).healthy;
  }
  if (connectorId === 'okta') {
    return deps.oktaActivities
      ? deps.oktaActivities.checkOktaHealth(
          hasNodeCfg ? (nodeCfg as unknown as OktaConfig) : undefined,
          tenantId,
        )
      : hasNodeCfg || Boolean(await installedCfg('okta'));
  }
  if (connectorId === 'github') {
    return deps.githubActivities
      ? deps.githubActivities.checkGitHubHealth(hasNodeCfg ? nodeCfg : undefined, tenantId)
      : hasNodeCfg || Boolean(await installedCfg('github'));
  }
  if (connectorId === 'servicenow') {
    return deps.serviceNowActivities
      ? deps.serviceNowActivities.checkServiceNowHealth(hasNodeCfg ? nodeCfg : undefined, tenantId)
      : hasNodeCfg || Boolean(await installedCfg('servicenow'));
  }
  if (connectorId === 'discord-webhook') {
    return deps.noAccountTargetActivities
      ? deps.noAccountTargetActivities.checkDiscordWebhookHealth(
          hasNodeCfg ? nodeCfg : undefined,
          tenantId,
        )
      : hasNodeCfg || Boolean(await installedCfg('discord-webhook'));
  }
  if (connectorId === 'google-sheets') {
    return deps.noAccountTargetActivities
      ? deps.noAccountTargetActivities.checkGoogleSheetsHealth(
          hasNodeCfg ? nodeCfg : undefined,
          tenantId,
        )
      : hasNodeCfg || Boolean(await installedCfg('google-sheets'));
  }
  if (connectorId === 'file-outbound') {
    return deps.noAccountTargetActivities
      ? deps.noAccountTargetActivities.checkFileOutboundHealth(
          hasNodeCfg ? nodeCfg : undefined,
          tenantId,
        )
      : hasNodeCfg || Boolean(await installedCfg('file-outbound'));
  }
  return false;
}
