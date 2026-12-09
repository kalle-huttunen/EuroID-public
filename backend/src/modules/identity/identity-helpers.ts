import { BadRequestException, ConflictException } from '@nestjs/common';
import { StandardUserDto, EmploymentContract, UserStatus } from '@shared/dtos/standard-user.dto';
import { DomainEventType } from '@infrastructure/events/event-types';
import type { IdentityDocument, LinkedAccount } from './schemas/identity.schema';
import { MAX_SOURCES } from './identity.constants';

/**
 * Structural type for identity-shaped documents passed to projectIdentityToUser.
 * Accepts both hydrated Mongoose documents and lean POJOs.
 */
export type IdentityLike = IdentityDocument | IdentityPlainObject;

interface IdentityPlainObject {
  _id?: { toString(): string } | string;
  profile?: Record<string, unknown>;
  metadata?: Record<string, unknown>;
  tenantId?: string;
  sources?: Array<{ sourceName: string; externalId: string; [key: string]: unknown }>;
  [key: string]: unknown;
}

/**
 * Deduplicate sources by (sourceName, externalId) and enforce max length.
 */
export function deduplicateAndValidateSources(sources: LinkedAccount[]): LinkedAccount[] {
  const seen = new Set<string>();
  const deduped = sources.filter((s) => {
    const key = `${s.sourceName}:${s.externalId}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  if (deduped.length > MAX_SOURCES) {
    throw new BadRequestException(
      `Identity sources array exceeds maximum of ${MAX_SOURCES} entries`,
    );
  }
  return deduped;
}

/**
 * The entry of `sources` an incoming record of `sourceName`/`externalId` replaces: the one with
 * that source key, else the only entry of that source (its key changed, e.g. a re-keyed HR
 * record); -1 to add it. An identity holding several records of one source (a Merge or Link of
 * two such identities) keeps each: a sync replaces only its own.
 */
export function sourceEntryIndex(
  sources: Array<{ sourceName: string; externalId: string }>,
  sourceName: string,
  externalId: string,
): number {
  const exact = sources.findIndex(
    (s) => s.sourceName === sourceName && s.externalId === externalId,
  );
  if (exact >= 0) return exact;
  const named = sources.flatMap((s, i) => (s.sourceName === sourceName ? [i] : []));
  return named.length === 1 ? named[0] : -1;
}

/**
 * Retry find-modify-save on VersionError (optimistic concurrency conflict).
 * Reloads, re-applies modifier, and retries up to maxAttempts times. `persist` replaces the
 * plain save (it must save the document once, e.g. reconcile it) and its result is returned.
 */
export async function saveWithRetry<T extends { save(): Promise<unknown> }>(
  load: () => Promise<T | null>,
  modify: (doc: T) => void | boolean | Promise<void | boolean>,
  context: string,
  logger: { warn: (msg: string) => void },
  maxAttempts = 3,
  persist?: (doc: T) => Promise<T>,
): Promise<T | null> {
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const doc = await load();
    if (!doc) return null;
    if ((await modify(doc)) === false) return doc;
    try {
      if (persist) return await persist(doc);
      await doc.save();
      return doc;
    } catch (err: unknown) {
      const isVersionError =
        err &&
        typeof err === 'object' &&
        'name' in err &&
        (err as { name: string }).name === 'VersionError';
      if (isVersionError) {
        logger.warn(`${context}: concurrent update, retry ${attempt + 1}/${maxAttempts}`);
        continue;
      }
      throw err;
    }
  }
  throw new ConflictException('Failed to update after max retries due to concurrent modifications');
}

/**
 * Backfill tenantId on the Identity. Its sources, controls and provisioning entries belong to its
 * tenant and carry none (the tenant plugin leaves embedded schemas alone).
 */
export function ensureTenantId(identity: IdentityDocument, fallbackTenantId: string): void {
  if (!identity.tenantId) identity.tenantId = fallbackTenantId;
}

/**
 * Primary Calculator: copy primary contract's title and department to root.
 */
export function computePrimaryFromContracts(user: StandardUserDto | Record<string, unknown>): void {
  const rec = user as Record<string, unknown>;
  const contracts = rec.contracts;
  if (!Array.isArray(contracts) || contracts.length === 0) return;

  const typedContracts = contracts as EmploymentContract[];
  const primary = typedContracts.find((c) => c?.isPrimary === true) ?? typedContracts[0];
  rec.jobTitle = primary.title;
  rec.departmentCode = primary.department;
  rec.departmentName = primary.department;
}

/**
 * Project Identity document to User-like shape for API responses.
 * Returns untyped for backward compatibility with existing callers.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- existing callers rely on dynamic access
export function projectIdentityToUser(doc: IdentityLike): any {
  const raw = isHydratedDocument(doc) ? doc.toObject() : doc;
  const obj = raw as IdentityPlainObject;
  return {
    ...(obj.profile || {}),
    _id: obj._id?.toString(),
    metadata: obj.metadata,
    tenantId: obj.tenantId,
  };
}

function isHydratedDocument(doc: IdentityLike): doc is IdentityDocument {
  return typeof (doc as IdentityDocument).toObject === 'function';
}

/** Convert StandardUserDto to profile object for new Identity creation. */
export function dtoToProfile(dto: StandardUserDto): Record<string, unknown> {
  const p = { ...dto } as Record<string, unknown>;
  p.sourceSystem = dto.sourceSystem;
  p.sourceUserId = dto.sourceUserId;
  p.tenantId = dto.tenantId;
  return p;
}

/** The profile of an identity as a plain object (a hydrated profile is a subdocument). */
export function profileOf(identity: IdentityDocument): Record<string, unknown> {
  const plain = typeof identity.toObject === 'function' ? identity.toObject() : identity;
  return ((plain as { profile?: unknown }).profile ?? {}) as Record<string, unknown>;
}

/**
 * The profile an edit is compared with: while the kill switch is on, its status is the one the
 * switch keeps (metadata.statusUnderKillSwitch), which a PATCHed status replaces; the stored
 * status stays SUSPENDED.
 */
export function profileUnderKillSwitch(identity: IdentityDocument): Record<string, unknown> {
  const profile = profileOf(identity);
  if (identity.controls?.isLoginDisabled !== true) return profile;
  const kept = (identity.metadata as { statusUnderKillSwitch?: string | null } | undefined)
    ?.statusUnderKillSwitch;
  return { ...profile, status: kept ?? undefined };
}

const isBlank = (value: unknown) => value === undefined || value === null || value === '';

const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** The fields of `updates` whose value differs from the profile's (empty counts as empty). */
export function changedProfileFields(
  profile: Record<string, unknown>,
  updates: Record<string, unknown>,
): string[] {
  const changed: string[] = [];
  for (const field of Object.keys(updates)) {
    if (field === 'customAttributes' && isPlainRecord(updates.customAttributes)) {
      const beforeCustom = isPlainRecord(profile.customAttributes) ? profile.customAttributes : {};
      for (const [key, after] of Object.entries(updates.customAttributes)) {
        if (after === undefined) continue;
        const before = beforeCustom[key];
        if (after === null) {
          if (before !== undefined && before !== null) changed.push(`customAttributes.${key}`);
        } else if (
          !(isBlank(before) && isBlank(after)) &&
          JSON.stringify(before) !== JSON.stringify(after)
        ) {
          changed.push(`customAttributes.${key}`);
        }
      }
      continue;
    }
    const before = profile[field];
    const after = updates[field];
    if (isBlank(before) && isBlank(after)) continue;
    if (JSON.stringify(before) !== JSON.stringify(after)) changed.push(field);
  }
  return changed;
}

/** Merge customAttributes patch over existing keys, deleting keys set to null. */
export function mergeCustomAttributes(
  existing: unknown,
  patch: Record<string, unknown>,
): Record<string, unknown> {
  const base = isPlainRecord(existing) ? existing : {};
  const merged: Record<string, unknown> = { ...base };
  for (const [k, v] of Object.entries(patch)) {
    if (v === null) delete merged[k];
    else if (v !== undefined) merged[k] = v;
  }
  return merged;
}

/** Plain profile fields of a hydrated or lean identity document. */
export function plainProfileOf(profile: unknown): Record<string, unknown> {
  const sub = profile as { toObject?: () => Record<string, unknown> } | null | undefined;
  if (typeof sub?.toObject === 'function') return sub.toObject();
  return (isPlainRecord(profile) ? profile : {}) as Record<string, unknown>;
}

/** Merge PATCH updates onto an existing profile, deep-merging customAttributes. */
export function mergeUpdatedProfile(
  existing: unknown,
  safeUpdates: Record<string, unknown>,
): { existingProfile: Record<string, unknown>; enrichedProfile: Record<string, unknown> } {
  const existingProfile = plainProfileOf(existing);
  const enrichedProfile: Record<string, unknown> = { ...existingProfile, ...safeUpdates };
  if (isPlainRecord(safeUpdates.customAttributes)) {
    enrichedProfile.customAttributes = mergeCustomAttributes(
      existingProfile.customAttributes,
      safeUpdates.customAttributes,
    );
  }
  return { existingProfile, enrichedProfile };
}

/** Emits identity.status_changed when reconciliation transitions an identity into a PAM-blocking status. */
export function emitBlockedStatusTransition(
  eventEmitter: {
    emit: (
      type: DomainEventType,
      aggregateId: string,
      payload: Record<string, unknown>,
      metadata: Record<string, unknown>,
    ) => void;
  },
  previousStatus: string | undefined,
  reconciled: IdentityDocument,
  tenantId: string,
): void {
  const next = reconciled.profile?.status;
  if (
    previousStatus !== next &&
    (next === UserStatus.SUSPENDED || next === UserStatus.TERMINATED || next === UserStatus.DELETED)
  ) {
    eventEmitter.emit(
      DomainEventType.IDENTITY_STATUS_CHANGED,
      String(reconciled._id),
      {
        identityId: String(reconciled._id),
        previousStatus: previousStatus ?? UserStatus.ACTIVE,
        newStatus: next,
        reason: 'source-reconciled',
      },
      { tenantId: reconciled.tenantId || tenantId },
    );
  }
}

/** Emits IDENTITY_SOURCES_CHANGED (and approaching-limit warning) after pushSourceAndReconcile adds a source. */
export function emitSourceAddedEvents(
  eventEmitter: {
    emit: (
      type: DomainEventType,
      aggregateId: string,
      payload: Record<string, unknown>,
      metadata: Record<string, unknown>,
    ) => void;
  },
  reconciled: IdentityDocument,
  sourceName: string,
  contractType: string | undefined,
  totalSourceCount: number,
  threshold: number,
  resolvedTenantId: string,
  options?: { writeback?: boolean; requester?: { actor: string; roles: string[] } },
): void {
  const aggregateId = reconciled._id?.toString() ?? '';
  eventEmitter.emit(
    DomainEventType.IDENTITY_SOURCES_CHANGED,
    aggregateId,
    {
      identityId: reconciled._id?.toString(),
      newSourceName: sourceName,
      totalSourceCount,
      contractType: contractType ?? 'primary',
      ...(options?.requester ? { requesterRoles: options.requester.roles } : {}),
    },
    {
      tenantId: resolvedTenantId,
      depth: options?.writeback ? 1 : 0,
      ...(options?.requester ? { actor: options.requester.actor } : {}),
    },
  );
  if (totalSourceCount >= threshold) {
    eventEmitter.emit(
      DomainEventType.IDENTITY_SOURCES_APPROACHING_LIMIT,
      aggregateId,
      {
        identityId: reconciled._id?.toString(),
        currentCount: totalSourceCount,
        maxAllowed: MAX_SOURCES,
      },
      { tenantId: resolvedTenantId },
    );
  }
}
