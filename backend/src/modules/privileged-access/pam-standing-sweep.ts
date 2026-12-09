import { isValidObjectId, type Model } from 'mongoose';
import type { IdentityDocument, LinkedAdminAccount } from '../identity/schemas/identity.schema';
import { NOT_DELETED } from '../identity/identity.constants';
import { linkedAdminParentId } from '../identity/linked-admin-identities';
import { EmploymentType } from '@shared/dtos/standard-user.dto';
import type { PamOktaStatusReader } from '@shared/types/pam-session';
import {
  awaitsOktaActivation,
  type OktaActivationDeps,
  type SweepAdmin,
} from './pam-okta-activation';
import type { PamSessionService } from './pam-session.service';

const OPEN_STATUSES = ['ACTIVE', 'ACTIVATING'];
const LEGACY_CHUNK_SIZE = 50;
const ADMIN_SELECT =
  '_id parentIdentityId profile.email profile.employmentType sources provisioning pamTargetState pamLastSweepAt';

export type PamTargetEnabledReader = (admin: SweepAdmin, tenantId: string) => Promise<boolean>;

export interface PamSweepOptions {
  readOktaStatus?: PamOktaStatusReader;
  isTargetEnabled?: PamTargetEnabledReader;
}

export interface StandingSweepDeps {
  identityModel: Model<IdentityDocument>;
  sessions: PamSessionService;
  limit: number;
  oktaDeps: OktaActivationDeps;
  entryOf: (
    parentId: string,
    adminId: string,
    tenantId: string,
  ) => Promise<LinkedAdminAccount | undefined>;
  logSummary: (started: number, waiting: number, awaitingActivation: number) => void;
}

interface SweepState {
  started: number;
  waiting: number;
  awaitingActivation: number;
}

/**
 * Bounded hourly sweep keeping all linked admin accounts standing-zero outside an open session:
 * uses paginated/cursor scans sorted by `(pamLastSweepAt, _id)` so repeatedly failing lower-id
 * accounts rotate fairly, and optionally checks `isTargetEnabled` for target-state drift.
 */
export async function runStandingStateSweep(
  deps: StandingSweepDeps,
  tenantId: string,
  readerOrOpts?: PamOktaStatusReader | PamSweepOptions,
): Promise<number> {
  const opts: PamSweepOptions =
    typeof readerOrOpts === 'function' ? { readOktaStatus: readerOrOpts } : (readerOrOpts ?? {});
  const seen = new Set<string>();
  const state: SweepState = { started: 0, waiting: 0, awaitingActivation: 0 };
  const now = new Date();

  const processCandidate = async (found: Record<string, unknown>): Promise<void> => {
    const adminId = String(found._id);
    if (seen.has(adminId)) return;
    seen.add(adminId);
    const parentId = await linkedAdminParentId(
      deps.identityModel,
      found as Parameters<typeof linkedAdminParentId>[1],
      tenantId,
    );
    if (!parentId) return;
    const admin = { ...found, parentIdentityId: parentId };
    const entry = await deps.entryOf(parentId, adminId, tenantId);
    if (entry && OPEN_STATUSES.includes(entry.status)) return;

    const unknownOrEnabled = found.pamTargetState !== 'disabled';
    if (unknownOrEnabled) {
      await handleUnknownOrEnabled(deps, adminId, admin, entry, tenantId, opts, now, state);
    } else if (opts.isTargetEnabled) {
      await handleDisabledDrift(
        deps,
        parentId,
        adminId,
        admin,
        tenantId,
        opts.isTargetEnabled,
        now,
        state,
      );
    }
  };

  const primaryCursor = deps.identityModel
    .find({
      tenantId,
      ...NOT_DELETED,
      $or: [
        { parentIdentityId: { $exists: true, $ne: null } },
        { 'profile.employmentType': EmploymentType.ADMIN_ACCOUNT },
      ],
    })
    .select(ADMIN_SELECT)
    .sort({ pamLastSweepAt: 1, _id: 1 })
    .lean()
    .cursor();

  for await (const found of primaryCursor) {
    await processCandidate(found as unknown as Record<string, unknown>);
  }

  // Fallback for legacy unlinked admin documents lacking parentIdentityId and ADMIN_ACCOUNT type.
  const legacyOwners = deps.identityModel
    .find({ tenantId, 'linkedAdminAccounts.0': { $exists: true } })
    .select('_id linkedAdminAccounts.identityId')
    .lean()
    .cursor();

  let chunk: string[] = [];
  const flushChunk = async () => {
    if (chunk.length === 0) return;
    const batch = await deps.identityModel
      .find({ _id: { $in: chunk }, tenantId, ...NOT_DELETED })
      .select(ADMIN_SELECT)
      .sort({ pamLastSweepAt: 1, _id: 1 })
      .lean()
      .exec();
    chunk = [];
    for (const found of batch) {
      await processCandidate(found as unknown as Record<string, unknown>);
    }
  };

  for await (const owner of legacyOwners) {
    for (const la of (owner as { linkedAdminAccounts?: Array<{ identityId: string }> })
      .linkedAdminAccounts ?? []) {
      if (isValidObjectId(la.identityId) && !seen.has(la.identityId)) {
        chunk.push(la.identityId);
        if (chunk.length >= LEGACY_CHUNK_SIZE) await flushChunk();
      }
    }
  }
  await flushChunk();

  if (state.started > 0 || state.waiting > 0 || state.awaitingActivation > 0) {
    deps.logSummary(state.started, state.waiting, state.awaitingActivation);
  }
  return state.started;
}

async function stampSweep(
  identityModel: Model<IdentityDocument>,
  adminId: string,
  tenantId: string,
  sweepAt: Date,
): Promise<void> {
  await identityModel
    .updateOne({ _id: adminId, tenantId }, { $set: { pamLastSweepAt: sweepAt } })
    .exec();
}

async function handleUnknownOrEnabled(
  deps: StandingSweepDeps,
  adminId: string,
  admin: Record<string, unknown>,
  entry: LinkedAdminAccount | undefined,
  tenantId: string,
  opts: PamSweepOptions,
  now: Date,
  state: SweepState,
): Promise<void> {
  if (state.started >= deps.limit) {
    state.waiting++;
    return;
  }
  const sweepAdmin = admin as unknown as SweepAdmin;
  if (
    opts.readOktaStatus &&
    entry &&
    (await awaitsOktaActivation(
      deps.oktaDeps,
      sweepAdmin,
      entry,
      tenantId,
      opts.readOktaStatus,
      now,
    ))
  ) {
    state.awaitingActivation++;
    return;
  }
  if (await deps.sessions.startDisable(adminId, tenantId, 'standing-state')) {
    await stampSweep(
      deps.identityModel,
      adminId,
      tenantId,
      new Date(now.getTime() + state.started),
    );
    state.started++;
  }
}

async function handleDisabledDrift(
  deps: StandingSweepDeps,
  parentId: string,
  adminId: string,
  admin: Record<string, unknown>,
  tenantId: string,
  isTargetEnabled: PamTargetEnabledReader,
  now: Date,
  state: SweepState,
): Promise<void> {
  if (state.started >= deps.limit) return;
  const sweepAdmin = admin as unknown as SweepAdmin;
  if (!(await isTargetEnabled(sweepAdmin, tenantId))) return;
  const freshEntry = await deps.entryOf(parentId, adminId, tenantId);
  if (freshEntry && OPEN_STATUSES.includes(freshEntry.status)) return;
  if (await deps.sessions.startDisable(adminId, tenantId, 'standing-state-drift')) {
    await stampSweep(
      deps.identityModel,
      adminId,
      tenantId,
      new Date(now.getTime() + state.started),
    );
    state.started++;
  }
}
