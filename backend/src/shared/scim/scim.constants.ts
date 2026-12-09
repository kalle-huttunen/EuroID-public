import { UserStatus } from '@shared/dtos/standard-user.dto';

/** SCIM 2.0 Schema URNs (RFC 7643) */
export const SCIM_SCHEMAS = {
  USER: 'urn:ietf:params:scim:schemas:core:2.0:User',
  GROUP: 'urn:ietf:params:scim:schemas:core:2.0:Group',
  ENTERPRISE_USER: 'urn:ietf:params:scim:schemas:extension:enterprise:2.0:User',
  LIST_RESPONSE: 'urn:ietf:params:scim:api:messages:2.0:ListResponse',
  PATCH_OP: 'urn:ietf:params:scim:api:messages:2.0:PatchOp',
  ERROR: 'urn:ietf:params:scim:api:messages:2.0:Error',
  SEARCH_REQUEST: 'urn:ietf:params:scim:api:messages:2.0:SearchRequest',
  SERVICE_PROVIDER_CONFIG: 'urn:ietf:params:scim:schemas:core:2.0:ServiceProviderConfig',
  RESOURCE_TYPE: 'urn:ietf:params:scim:schemas:core:2.0:ResourceType',
  SCHEMA: 'urn:ietf:params:scim:schemas:core:2.0:Schema',
} as const;

/** SCIM content type */
export const SCIM_CONTENT_TYPE = 'application/scim+json';

/** SCIM also accepts standard JSON */
export const SCIM_ACCEPT_TYPES = ['application/scim+json', 'application/json'];

/**
 * Profile statuses a SCIM User shows as `active: true`; every other status is inactive. The
 * identity and leavers modules read the same list (modules/identity/idp-deactivation.ts).
 */
export const SCIM_ACTIVE_STATUSES: string[] = [UserStatus.ACTIVE, UserStatus.PENDING];
