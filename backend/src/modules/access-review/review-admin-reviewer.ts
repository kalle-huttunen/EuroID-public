/**
 * Who may hold and decide an access review item of a linked admin account (an admin-side item):
 * an active console user (AdminUser) of the tenant whose role may create the item's tier
 * (mayCreateAdminTier; no tier recorded: super-admin), and who is not the person whose admin
 * account it is. AdminUser is exempt from the tenant plugin, so the filter names the tenant
 * itself; addresses are compared through normalizeEmail. Campaign activation assigns by it,
 * and the overdue escalation moves an admin-side item only to a target it accepts.
 */
import type { Model } from 'mongoose';
import { normalizeEmail } from '@shared/utils/email';
import { mayCreateAdminTier } from '../privileged-access/admin-tier-roles';
import type { AdminUserDocument } from '../auth/schemas/admin-user.schema';

export async function qualifiedReviewer(
  adminUserModel: Model<AdminUserDocument>,
  email: string | undefined,
  adminTier: string | undefined,
  personEmail: string | undefined,
  tenantId: string,
): Promise<boolean> {
  const address = normalizeEmail(email ?? '');
  if (!address) return false;
  if (personEmail && address === normalizeEmail(personEmail)) return false;
  const user = (await adminUserModel
    .findOne({ email: address, tenantId, isActive: true })
    .select('role')
    .lean()
    .exec()) as { role?: string } | null;
  return !!user?.role && mayCreateAdminTier([user.role], adminTier ?? '');
}
