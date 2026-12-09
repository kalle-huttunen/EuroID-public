/**
 * What a campaign reviews of a machine identity: a SCIM service account's token scopes, and a
 * platform admin's EuroID role (an ADMIN_ACCOUNT with a `local-auth` source). A linked admin
 * identity never arrives here: ReviewAdminAccessService.subjects reviews it under its owner.
 */
import type { Model } from 'mongoose';
import type { AdminUserDocument } from '../auth/schemas/admin-user.schema';
import type { EntitlementCatalogService } from '../entitlement-catalog/entitlement-catalog.service';
import type { ScimTokenDocument } from '../scim-inbound/schemas/scim-token.schema';
import type { ProjectedIdentity } from './review-campaign-identities';
import type { ReviewEntitlement } from './schemas/review-item.schema';

/**
 * The machine identity's entitlements, or null for an identity that is no machine identity.
 * A service account's `createdBy` is set to its token's creator (its reviewer).
 */
export async function machineEntitlements(
  user: ProjectedIdentity,
  scimTokenModel: Model<ScimTokenDocument>,
  adminUserModel: Model<AdminUserDocument>,
  entitlementCatalog: EntitlementCatalogService,
): Promise<ReviewEntitlement[] | null> {
  const entitlements: ReviewEntitlement[] = [];
  const employmentType = user?.employmentType;

  if (employmentType === 'SERVICE_ACCOUNT') {
    const scimSource = user?.sources?.find((s) => s.sourceName === 'scim-token');
    if (scimSource?.externalId) {
      const token = await scimTokenModel.findById(scimSource.externalId).lean().exec();
      if (token?.scopes?.length) {
        for (const scope of token.scopes) {
          const policyManaged = await entitlementCatalog.isPolicyManaged(
            'euroid-scim',
            scope,
            scope,
          );
          entitlements.push({
            system: 'euroid-scim',
            type: 'license',
            name: scope,
            nativeId: scope,
            policyManaged,
          });
        }
      }
      user.createdBy = token?.createdBy;
    }
    return entitlements;
  }

  if (employmentType === 'ADMIN_ACCOUNT') {
    const authSource = user?.sources?.find((s) => s.sourceName === 'local-auth');
    if (authSource?.externalId) {
      const admin = await adminUserModel.findById(authSource.externalId).lean().exec();
      if (admin?.role) {
        const policyManaged = await entitlementCatalog.isPolicyManaged(
          'euroid-admin',
          admin.role,
          admin.role,
        );
        entitlements.push({
          system: 'euroid-admin',
          type: 'group',
          name: admin.role,
          nativeId: admin.role,
          policyManaged,
        });
      }
    }
    return entitlements;
  }
  return null;
}
