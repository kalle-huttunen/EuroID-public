/**
 * The index of identities by the admin identities their linkedAdminAccounts entries name, in the
 * tenant, over the documents that have an entry: isNamedAsLinkedAdmin (linked-admin-identities.ts)
 * reads it. The schema (identity.schema.ts) and
 * migrations/20261201000001-identity-linked-admin-entry-index use these. Dependency-free, so the
 * schema can import it.
 */
export const LINKED_ADMIN_ENTRY_INDEX = 'tenantId_1_linkedAdminAccounts.identityId_1';
export const LINKED_ADMIN_ENTRY_INDEX_KEY = {
  tenantId: 1,
  'linkedAdminAccounts.identityId': 1,
} as const;
export const LINKED_ADMIN_ENTRY_INDEX_OPTIONS = {
  name: LINKED_ADMIN_ENTRY_INDEX,
  partialFilterExpression: { 'linkedAdminAccounts.identityId': { $exists: true } },
};
