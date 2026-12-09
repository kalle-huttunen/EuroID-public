/**
 * The single refresh token slot of builds before refresh sessions (admin_users.refreshTokenHash
 * and refreshTokenExpiresAt). This build never writes it: a token still held in it is accepted
 * once by POST /auth/refresh and becomes a session (AuthLocalService.refresh), and POST
 * /auth/logout clears it. Every path that ends all sessions unsets it too. Kept in one file so
 * the path can be removed in one piece once no browser can hold such a token any more.
 */
import { UnauthorizedException } from '@nestjs/common';
import type { Model } from 'mongoose';
import { hashRefreshToken } from './admin-session-token';
import type { AdminUserDocument } from './schemas/admin-user.schema';

const LEGACY_SLOT = { refreshTokenHash: 1, refreshTokenExpiresAt: 1 } as const;

/**
 * The active admin whose slot holds `refreshToken`. 401 for none; an expired slot is cleared and
 * answers 401 `Refresh token expired`.
 */
export async function findLegacyAdmin(
  adminModel: Model<AdminUserDocument>,
  refreshToken: string,
): Promise<AdminUserDocument> {
  const hash = hashRefreshToken(refreshToken);
  const admin = await adminModel.findOne({ refreshTokenHash: hash, isActive: true });
  if (!admin) throw new UnauthorizedException('Invalid refresh token');
  if (admin.refreshTokenExpiresAt && new Date() > admin.refreshTokenExpiresAt) {
    await adminModel.updateOne({ _id: admin._id, refreshTokenHash: hash }, { $unset: LEGACY_SLOT });
    throw new UnauthorizedException('Refresh token expired');
  }
  return admin;
}

/**
 * Takes the token out of the slot, only while it is still there: of two refreshes with one token
 * only one gets true, so the token never works twice.
 */
export async function claimLegacySlot(
  adminModel: Model<AdminUserDocument>,
  adminId: AdminUserDocument['_id'],
  refreshToken: string,
): Promise<boolean> {
  const claimed = await adminModel.updateOne(
    { _id: adminId, refreshTokenHash: hashRefreshToken(refreshToken) },
    { $unset: LEGACY_SLOT },
  );
  return claimed.matchedCount === 1;
}

/** Sign-out with a slot token: the admin whose slot held it, or null when none did. */
export async function clearLegacySlot(
  adminModel: Model<AdminUserDocument>,
  refreshToken: string,
): Promise<AdminUserDocument | null> {
  return adminModel.findOneAndUpdate(
    { refreshTokenHash: hashRefreshToken(refreshToken) },
    { $unset: LEGACY_SLOT },
    { projection: { email: 1, tenantId: 1 } },
  );
}
