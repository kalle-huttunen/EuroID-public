import type { Model } from 'mongoose';
import { toOperationType } from '@shared/utils/entitlement-operation-type';
import { escapeRegex } from '@shared/utils/escape-regex';
import { catalogSystemName, sameSystem } from '@shared/utils/normalize-system-name';
import { sameEntitlementName, type RequestGrant } from '@shared/utils/entitlement-delta';
import type { EntitlementCatalogDocument } from '../entitlement-catalog/schemas/entitlement-catalog.schema';
import type { AccessRequestDocument } from './schemas/access-request.schema';
import { HELD_REQUEST_STATUSES, heldRequests } from './held-requests';

/**
 * The entitlements the identity's active access requests grant (ACTIVE, or PROVISIONING and not
 * stale: heldRequests), the identity as target, or as requester of a request without one: findActiveRequestsForIdentity's
 * rule), each with its native id, the one provisioning used, and the catalog's display name for
 * it where that name ties to it alone (withCatalogNames). Entitlements without a native id are
 * never provisioned and are left out. Read only, for the mover and its access preview, which must
 * not remove what a request granted (withoutRequestGrants).
 */
export async function activeRequestGrants(
  model: Model<AccessRequestDocument>,
  catalog: Model<EntitlementCatalogDocument>,
  tenantId: string,
  identityId: string,
): Promise<RequestGrant[]> {
  const requests = (await model
    .find(
      {
        tenantId,
        $or: [
          { targetIdentityId: identityId },
          { targetIdentityId: null, requesterId: identityId },
        ],
        status: { $in: HELD_REQUEST_STATUSES },
      },
      { entitlements: 1, requestId: 1, status: 1, updatedAt: 1 },
    )
    .lean()
    .exec()) as Array<{
    requestId?: string;
    status?: string;
    updatedAt?: Date;
    entitlements?: Array<{ system: string; entitlementType?: string; nativeId?: string }>;
  }>;
  const grants = heldRequests(requests).flatMap((request) =>
    (request.entitlements ?? [])
      .filter((e): e is typeof e & { nativeId: string } => !!e.nativeId)
      .map((e) => ({
        system: e.system,
        type: toOperationType(e.entitlementType),
        nativeId: e.nativeId,
      })),
  );
  return withCatalogNames(catalog, tenantId, grants);
}

type CatalogRow = { system: string; type?: string; name?: string; nativeId?: string };
const CATALOG_FIELDS = { system: 1, type: 1, name: 1, nativeId: 1 };
/**
 * The name in any case, as sameEntitlementName compares it (simple case folding). A regex keeps
 * the read on the { tenantId, system, name } index: a case-insensitive collation would need an
 * index with that collation, and the collection has none, so it read every row with a native id.
 */
const anyCase = (name: string) => new RegExp(`^${escapeRegex(name)}$`, 'i');

/**
 * Each grant with the name the tenant's catalog gives its native id, so a policy that names the
 * entitlement by that name (an Entra ID group by display name) is matched without a call to the
 * target. Only a name no other native id of the system and type carries, in any case: Entra ID
 * display names are not unique, and the apply path refuses a name two groups share
 * (EntraEntitlementsService.resolveGroupId), so such a name ties the policy to no one group.
 */
async function withCatalogNames(
  catalog: Model<EntitlementCatalogDocument>,
  tenantId: string,
  grants: RequestGrant[],
): Promise<RequestGrant[]> {
  if (grants.length === 0) return grants;
  const sameEntitlement = (row: CatalogRow, grant: RequestGrant) =>
    sameSystem(row.system, grant.system) && toOperationType(row.type) === grant.type;
  const own = (await catalog
    .find(
      { tenantId, nativeId: { $in: [...new Set(grants.map((g) => g.nativeId))] } },
      CATALOG_FIELDS,
    )
    .lean()
    .exec()) as CatalogRow[];
  const ownRow = (grant: RequestGrant) =>
    own.find((row) => row.nativeId === grant.nativeId && sameEntitlement(row, grant));
  const nameOf = (grant: RequestGrant) => ownRow(grant)?.name?.trim();
  const named = grants.filter((grant) => !!nameOf(grant));
  if (named.length === 0) return grants;
  const names = [...new Set(named.map((grant) => nameOf(grant) as string))];
  // The catalog stores a system under its catalog name; the request may name it otherwise
  const systems = [
    ...new Set(
      named.flatMap((g) => [catalogSystemName(g.system), g.system, ownRow(g)?.system ?? '']),
    ),
  ];
  const carriers = (await catalog
    .find(
      {
        tenantId,
        system: { $in: systems },
        name: { $in: names.map(anyCase) },
        nativeId: { $type: 'string' },
      },
      CATALOG_FIELDS,
    )
    .lean()
    .exec()) as CatalogRow[];
  return grants.map((grant) => {
    const name = nameOf(grant);
    if (!name) return grant;
    const ids = new Set(
      carriers
        .filter((row) => sameEntitlement(row, grant) && sameEntitlementName(row.name, name))
        .map((row) => row.nativeId),
    );
    return ids.size === 1 && ids.has(grant.nativeId) ? { ...grant, name } : grant;
  });
}
