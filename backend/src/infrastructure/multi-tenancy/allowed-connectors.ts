import { ForbiddenException } from '@nestjs/common';
import { sameSystem } from '@shared/utils/normalize-system-name';
import { Tenant, TenantSchema } from './schemas/tenant.schema';

export interface AllowedConnectorsLookup {
  getAllowedConnectors(tenantId: string): Promise<string[] | undefined>;
}

interface ModelWithConnection {
  db?: {
    models?: Record<string, unknown>;
    model?: (name: string, schema: unknown) => unknown;
  };
}

interface CanvasNodeLike {
  id?: string;
  type?: string;
  data?: { role?: unknown; type?: unknown };
}

interface RegistryLike {
  getAll(): Array<{ id: string }>;
}

/** Whether `connectorId` is permitted by a non-empty tenant `allowedConnectors` list. */
export function isConnectorAllowed(connectorId: string, allowed: readonly string[]): boolean {
  const target = connectorId.trim().toLowerCase();
  if (!target) return true;
  return allowed.some((entry) => {
    const candidate = entry.trim().toLowerCase();
    return candidate === target || sameSystem(entry, connectorId);
  });
}

async function readAllowedFromModel(
  model: ModelWithConnection | undefined,
  tenantId: string,
): Promise<string[] | undefined> {
  if (!model?.db?.models && typeof model?.db?.model !== 'function') return undefined;
  const tenantModel = (model.db.models?.[Tenant.name] ??
    model.db.model?.(Tenant.name, TenantSchema)) as
    | {
        findOne: (
          filter: Record<string, unknown>,
          projection: Record<string, number>,
        ) => {
          lean: () => {
            exec: () => Promise<{ settings?: { allowedConnectors?: unknown } } | null>;
          };
        };
      }
    | undefined;
  if (!tenantModel) return undefined;
  const doc = await tenantModel
    .findOne({ tenantId }, { 'settings.allowedConnectors': 1 })
    .lean()
    .exec();
  const list = doc?.settings?.allowedConnectors;
  if (!Array.isArray(list) || list.length === 0) return undefined;
  const normalized = list.filter((x): x is string => typeof x === 'string' && x.trim().length > 0);
  return normalized.length > 0 ? normalized : undefined;
}

/**
 * Throws ForbiddenException naming `connectorId` if the active tenant defines a non-empty
 * `settings.allowedConnectors` list that excludes `connectorId`.
 */
export async function assertConnectorAllowed(
  connectorId: string,
  tenantId: string,
  tenantLookup?: AllowedConnectorsLookup,
  model?: unknown,
): Promise<void> {
  const allowed = tenantLookup
    ? await tenantLookup.getAllowedConnectors(tenantId)
    : await readAllowedFromModel(model as ModelWithConnection | undefined, tenantId);
  if (!allowed || allowed.length === 0) return;
  if (!isConnectorAllowed(connectorId, allowed)) {
    throw new ForbiddenException(`Connector "${connectorId}" is not allowed for this tenant`);
  }
}

/**
 * Resolves the connector id of a blueprint canvas node, or undefined for Brain/policy nodes.
 */
export function resolveCanvasNodeConnectorId(
  node: CanvasNodeLike,
  registry?: RegistryLike,
): string | undefined {
  if (node.id === 'euroid-core' || node.data?.role === 'brain') return undefined;
  if (node.type === 'condition' || node.type === 'action') return undefined;
  if (typeof node.data?.type === 'string' && node.data.type.trim()) {
    return node.data.type.trim();
  }
  if (node.data?.role !== 'source' && node.data?.role !== 'target') return undefined;
  const idLower = (node.id ?? '').toLowerCase();
  if (!idLower) return undefined;
  const known = registry?.getAll().map((m) => m.id) ?? [];
  const matched = known.find((id) => idLower === id || idLower.startsWith(`${id}-`));
  if (matched) return matched;
  if (idLower.includes('entra') || idLower.includes('azure')) return 'entra-id';
  if (/^ad([-_]|$)/.test(idLower) || idLower.includes('active-directory')) return 'ad';
  return node.id;
}
