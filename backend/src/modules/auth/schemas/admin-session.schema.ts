import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document, Types } from 'mongoose';

export type AdminSessionDocument = AdminSession & Document<Types.ObjectId>;

/** A refresh token the session rotated away: only its hash, kept to recognise a replay. */
@Schema({ _id: false })
export class RetiredRefreshToken {
  /** SHA-256 hex of the retired token. */
  @Prop({ type: String, required: true })
  hash!: string;

  @Prop({ type: Date, required: true })
  retiredAt!: Date;
}

const RetiredRefreshTokenSchema = SchemaFactory.createForClass(RetiredRefreshToken);

/**
 * One refresh session of a console admin: one per completed sign-in, so each browser or device
 * refreshes on its own (admin-session.service.ts). It holds hashes, never a token, and no address
 * or device detail. The session `_id` is the part of the refresh token before the dot: a handle
 * that gives nothing by itself.
 */
@Schema({ collection: 'admin_sessions', timestamps: { createdAt: true, updatedAt: false } })
export class AdminSession {
  /** admin_users._id as text */
  @Prop({ type: String, required: true })
  adminUserId!: string;

  /** The admin's tenant when the session started. */
  @Prop({ type: String, required: true })
  tenantId!: string;

  /** SHA-256 hex of the current refresh token (the whole token string). */
  @Prop({ type: String, required: true })
  tokenHash!: string;

  /** The tokens this session rotated away, oldest first. */
  @Prop({ type: [RetiredRefreshTokenSchema], default: [] })
  retiredTokens!: RetiredRefreshToken[];

  /** The admin's tokenVersion when the session started; a refresh needs it to still match. */
  @Prop({ type: Number, required: true })
  tokenVersion!: number;

  /** The sign-in, then the last rotation. */
  @Prop({ type: Date, required: true })
  lastUsedAt!: Date;

  /** lastUsedAt plus the refresh lifetime; the TTL index removes the session after it. */
  @Prop({ type: Date, required: true })
  expiresAt!: Date;

  createdAt?: Date;
}

export const AdminSessionSchema = SchemaFactory.createForClass(AdminSession);
AdminSessionSchema.index({ adminUserId: 1, lastUsedAt: -1 });
AdminSessionSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

// Exempt from the tenant plugin, as AdminUser: refresh and sign-out are public routes without a
// tenant context. Every query names the session _id or the adminUserId.
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- Mongoose schema options do not expose custom keys; cast required for plugin bypass flag
AdminSessionSchema.set('skipTenantPlugin' as any, true);
