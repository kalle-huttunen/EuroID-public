import type { BlueprintsService } from '../modules/blueprints/blueprints.service';
import type { EntraService } from '../modules/connectors/entra-connector/entra.service';
import type { AdService } from '../modules/connectors/ad-connector/ad.service';
import type { AdConfig } from '../modules/connectors/ad-connector/ad.interface';
import type { SCIMService } from '../modules/connectors/scim-connector/scim.service';
import type { SCIMConnectorConfig } from '../modules/connectors/scim-connector/scim.interface';
import type { OktaService } from '../modules/connectors/okta-connector/okta.service';
import {
  provisionedSystems,
  targetAccountId,
} from '../modules/identity/identity-provisioning.service';
import { offboardingTargetKind } from '../workflows/offboarding-targets';
import type { PamTargetEnabledReader } from '../modules/privileged-access/pam-standing-sweep';
import type { IdentityDocument } from '../modules/identity/schemas/identity.schema';

export interface PamTargetDriftDeps {
  blueprintsService?: BlueprintsService;
  entraService?: EntraService;
  adService?: AdService;
  scimService?: SCIMService;
  oktaService?: OktaService;
  warn: (message: string) => void;
}

/**
 * Builds an `isTargetEnabled` reader for the hourly PAM standing-state sweep (`FOLLOWUPS:10`):
 * checks target connectors for any admin identity that still shows enabled remotely even when
 * its local `pamTargetState` is `disabled` outside a privileged session.
 */
export function buildTargetEnabledReader(
  deps: PamTargetDriftDeps,
): PamTargetEnabledReader | undefined {
  const { blueprintsService, entraService, adService, scimService, oktaService, warn } = deps;
  if (!entraService && !adService && !scimService && !oktaService) return undefined;

  const configCache = new Map<string, Record<string, unknown> | null>();
  const getConfig = async (connectorId: string): Promise<Record<string, unknown> | null> => {
    if (configCache.has(connectorId)) return configCache.get(connectorId) ?? null;
    if (!blueprintsService) {
      configCache.set(connectorId, null);
      return null;
    }
    const blueprint = await blueprintsService.getLatestBlueprint();
    if (!blueprint) {
      configCache.set(connectorId, null);
      return null;
    }
    const node = blueprint.nodes.find((n: Record<string, unknown>) => {
      const data = n.data as Record<string, unknown> | undefined;
      const nodeId = n.id as string | undefined;
      return (
        nodeId === connectorId ||
        data?.type === connectorId ||
        nodeId?.toLowerCase?.().includes(connectorId.toLowerCase()) ||
        (data?.type as string | undefined)?.toLowerCase?.().includes(connectorId.toLowerCase())
      );
    });
    const data = node?.data as Record<string, unknown> | undefined;
    const cfg = (data?.config as Record<string, unknown>) ?? null;
    configCache.set(connectorId, cfg);
    return cfg;
  };

  return async (admin): Promise<boolean> => {
    const doc = admin as unknown as IdentityDocument;
    const login = admin.profile?.email ?? '';
    for (const system of provisionedSystems(doc)) {
      const kind = offboardingTargetKind(system);
      const externalId = targetAccountId(doc.sources, system);
      try {
        if (kind === 'entra' && entraService && externalId) {
          const state = await entraService.getCredentialState(externalId);
          if (state.accountEnabled === true) return true;
        } else if (kind === 'ad' && adService && externalId) {
          const cfg = await getConfig('ad');
          if (!cfg) continue;
          const state = await adService.getCredentialState(cfg as unknown as AdConfig, externalId);
          if (state.accountEnabled === true) return true;
        } else if (kind === 'scim' && scimService && login) {
          const cfg = await getConfig('scim');
          if (!cfg) continue;
          const account = await scimService.getUserByEmail(
            cfg as unknown as SCIMConnectorConfig,
            login,
          );
          if (account?.accountEnabled === true) return true;
        } else if (kind === 'okta' && oktaService && (externalId || login)) {
          const status = await oktaService.getUserStatus({ oktaUserId: externalId, login });
          if (status?.status === 'ACTIVE') return true;
        }
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        warn(`[PAM] Could not inspect ${system} standing state for ${String(admin._id)}: ${msg}`);
      }
    }
    return false;
  };
}
