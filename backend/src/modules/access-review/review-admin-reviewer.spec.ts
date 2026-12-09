/**
 * Who may hold and decide an access review item of a linked admin account: an active console
 * user of the tenant whose role may create the item's tier, and never the person whose admin
 * account it is (in-memory MongoDB; AdminUser is exempt from the tenant plugin, so the lookup
 * must name the tenant itself).
 */
import mongoose, { Model } from 'mongoose';
import { clearTestDb, closeTestDb, connectTestDb } from '@testing';
import {
  AdminUser,
  AdminUserSchema,
  type AdminUserDocument,
} from '../auth/schemas/admin-user.schema';
import { qualifiedReviewer } from './review-admin-reviewer';

const A = 'tenant-a';
const PERSON = 'ada@a.example';

describe('qualifiedReviewer (MongoDB)', () => {
  let users: Model<AdminUserDocument>;

  beforeAll(async () => {
    await connectTestDb();
    users = (mongoose.models[AdminUser.name] ??
      mongoose.model(AdminUser.name, AdminUserSchema)) as unknown as Model<AdminUserDocument>;
  });

  afterEach(async () => {
    await clearTestDb();
  });

  afterAll(async () => {
    await closeTestDb();
  });

  const user = (email: string, role: string, extra: Record<string, unknown> = {}) =>
    users.create({ email, name: email, role, tenantId: A, passwordHash: 'x', ...extra });
  const ask = (email: string, tier: string | undefined, person = PERSON) =>
    qualifiedReviewer(users, email, tier, person, A);

  it('accepts an active console user of the tenant whose role may create the tier', async () => {
    await user('pat@a.example', 'policy-admin');
    await user('sue@a.example', 'super-admin');
    expect(await ask('pat@a.example', 'TIER_1')).toBe(true);
    expect(await ask('sue@a.example', 'TIER_0')).toBe(true);
    expect(await ask('pat@a.example', 'TIER_0')).toBe(false);
  });

  it('refuses a console user who belongs to another tenant', async () => {
    await user('sue@b.example', 'super-admin', { tenantId: 'tenant-b' });
    expect(await ask('sue@b.example', 'TIER_1')).toBe(false);
  });

  it('matches the address without case', async () => {
    await user('pat@a.example', 'policy-admin');
    expect(await ask(' Pat@A.Example ', 'TIER_1')).toBe(true);
  });

  it('refuses an inactive user, a role below the tier, and the person', async () => {
    await user('old@a.example', 'super-admin', { isActive: false });
    await user('ops@a.example', 'operator');
    await user(PERSON, 'super-admin');
    expect(await ask('old@a.example', 'TIER_1')).toBe(false);
    expect(await ask('ops@a.example', 'TIER_2')).toBe(false);
    expect(await ask('ADA@a.example', 'TIER_1')).toBe(false);
    expect(await ask('', 'TIER_1')).toBe(false);
  });

  it('asks super-admin when the tier is not recorded', async () => {
    await user('pat@a.example', 'policy-admin');
    await user('sue@a.example', 'super-admin');
    expect(await ask('pat@a.example', undefined)).toBe(false);
    expect(await ask('sue@a.example', undefined)).toBe(true);
  });
});
