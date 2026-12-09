/**
 * The work state of the backfilled baseline check on in-memory MongoDB with the tenant plugin:
 * the listing a pass reads, what a check records, when a baseline is verified (and only then its
 * marker removed, with the audit and timeline entries), the claim of a decision and its release,
 * the settle step of a removal, and tenant isolation. The identity side is the real
 * IdentityOnionService; the audit log and the timeline are mocks.
 */
import { BadRequestException, ConflictException } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { Test, TestingModule } from '@nestjs/testing';
import { MongooseModule, getModelToken } from '@nestjs/mongoose';
import mongoose, { Model } from 'mongoose';
import { tenantPlugin } from '@infrastructure/multi-tenancy/tenant.plugin';
import { withTenantContext } from '@infrastructure/multi-tenancy/tenant-context.helper';
import { LoggerFactoryService } from '@infrastructure/observability/contextual-logger.service';
import { closeTestDb, createMockLoggerFactory, testDbUri } from '@testing';
import type {
  BaselineCheckPlan,
  BaselineCheckResult,
  BaselineFinding,
  BaselineRemovalOutcome,
} from '@shared/types/baseline-check';
import { AuditService } from '../audit/audit.service';
import { IdentityOnionService } from '../identity/identity-onion.service';
import { IdentityService } from '../identity/identity.service';
import { ReconciliationConfigService } from '../identity/reconciliation-config.service';
import { UserEventService } from '../identity/user-event.service';
import { Identity, IdentityDocument, IdentitySchema } from '../identity/schemas/identity.schema';
import {
  BaselineVerification,
  BaselineVerificationDocument,
  BaselineVerificationSchema,
} from './schemas/baseline-verification.schema';
import { BaselineVerificationStore } from './baseline-verification.store';

mongoose.plugin(tenantPlugin);

const A = 'tenant-a';
const B = 'tenant-b';
const BACKFILLED_AT = new Date('2026-11-29T00:00:00Z');

const finding = (nativeId: string, over: Partial<BaselineFinding> = {}): BaselineFinding => ({
  system: 'entra',
  connector: 'entra',
  type: 'group',
  targetId: nativeId,
  nativeId,
  name: nativeId,
  sourcePolicy: 'Sales',
  ...over,
});
const ref = (f: BaselineFinding) => ({ system: f.system, type: f.type, nativeId: f.nativeId });

const CHECK: BaselineCheckPlan = {
  outcome: 'check',
  systems: [
    {
      system: 'entra',
      connector: 'entra',
      candidates: [{ type: 'group', targetId: 'g-1' }],
      justified: [],
    },
  ],
  unchecked: [],
  requestGrants: [],
};
const result = (
  findings: BaselineFinding[],
  unchecked: BaselineCheckResult['unchecked'] = [],
): BaselineCheckResult => ({ findings, unchecked });

describe('BaselineVerificationStore (MongoDB)', () => {
  let moduleRef: TestingModule;
  let store: BaselineVerificationStore;
  let identities: Model<IdentityDocument>;
  let records: Model<BaselineVerificationDocument>;
  const audit = { log: jest.fn() };
  const timeline = { recordEvent: jest.fn() };

  beforeAll(async () => {
    const { factory: loggerFactory } = createMockLoggerFactory();
    moduleRef = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({ isGlobal: true }),
        MongooseModule.forRoot(testDbUri()),
        MongooseModule.forFeature([
          { name: Identity.name, schema: IdentitySchema },
          { name: BaselineVerification.name, schema: BaselineVerificationSchema },
        ]),
      ],
      providers: [
        BaselineVerificationStore,
        IdentityOnionService,
        {
          provide: IdentityService,
          useFactory: (onion: IdentityOnionService) => ({
            markAccessBaselineVerified: (
              ...args: Parameters<IdentityOnionService['markAccessBaselineVerified']>
            ) => onion.markAccessBaselineVerified(...args),
          }),
          inject: [IdentityOnionService],
        },
        {
          provide: ReconciliationConfigService,
          useValue: { getHrSourceTags: jest.fn().mockResolvedValue(['hr']) },
        },
        { provide: LoggerFactoryService, useValue: loggerFactory },
        { provide: AuditService, useValue: audit },
        { provide: UserEventService, useValue: timeline },
      ],
    }).compile();
    store = moduleRef.get(BaselineVerificationStore);
    identities = moduleRef.get(getModelToken(Identity.name));
    records = moduleRef.get(getModelToken(BaselineVerification.name));
  });

  afterAll(async () => {
    await moduleRef?.close();
    await closeTestDb();
  });

  afterEach(async () => {
    await withTenantContext(A, () => identities.deleteMany({ tenantId: A }).exec());
    await withTenantContext(B, () => identities.deleteMany({ tenantId: B }).exec());
    await withTenantContext(A, () => records.deleteMany({ tenantId: A }).exec());
    await withTenantContext(B, () => records.deleteMany({ tenantId: B }).exec());
    audit.log.mockReset();
    timeline.recordEvent.mockReset();
  });

  let seq = 0;
  /** A live identity; `backfilled`: its baseline carries the migration's marker. */
  async function seed(
    tenantId: string,
    opts: { backfilled?: boolean; deleted?: boolean } = {},
  ): Promise<string> {
    seq += 1;
    return withTenantContext(tenantId, async () => {
      const doc = await identities.create({
        tenantId,
        profile: { firstName: 'Ada', lastName: `L${seq}`, email: `ada${seq}@acme.test` },
        accessBaseline: {
          attributes: { departmentName: 'Sales' },
          recordedAt: BACKFILLED_AT,
          recordedBy: 'provisioning',
          ...(opts.backfilled === false ? {} : { backfilledAt: BACKFILLED_AT }),
        },
        ...(opts.deleted ? { deletedAt: new Date() } : {}),
      });
      return doc._id.toString();
    });
  }

  const baselineOf = (tenantId: string, id: string) =>
    withTenantContext(tenantId, async () => {
      const doc = await identities.findOne({ _id: id }).lean().exec();
      return (doc as { accessBaseline?: Record<string, unknown> } | null)?.accessBaseline;
    });
  const recordOf = (tenantId: string, id: string) =>
    withTenantContext(tenantId, () => records.findOne({ tenantId, identityId: id }).lean().exec());
  /** When the record the admin's list showed was checked: what a decision sends back. */
  const seenAt = async (tenantId: string, id: string) =>
    new Date((await recordOf(tenantId, id))?.checkedAt as Date);

  it("lists the tenant's live identities with a backfilled baseline in id order after the cursor", async () => {
    const first = await seed(A);
    await seed(A, { backfilled: false });
    const second = await seed(A);
    await seed(A, { deleted: true });
    const third = await seed(A);
    await seed(B);

    await expect(store.listBackfilled(A, null, 10)).resolves.toEqual([first, second, third]);
    await expect(store.listBackfilled(A, null, 2)).resolves.toEqual([first, second]);
    await expect(store.listBackfilled(A, second, 2)).resolves.toEqual([third]);
    await expect(store.listBackfilled(A, third, 2)).resolves.toEqual([]);
  });

  it('a check with nothing held and nothing unread verifies the baseline and removes backfilledAt', async () => {
    const id = await seed(A);

    await expect(store.recordCheck(A, id, CHECK, result([]), 'run-1')).resolves.toBe('verified');

    const baseline = await baselineOf(A, id);
    expect(baseline).not.toHaveProperty('backfilledAt');
    expect(baseline?.backfillVerified).toMatchObject({
      by: 'system:baseline-verification',
      as: 'nothing-held',
    });
    expect(await recordOf(A, id)).toMatchObject({
      status: 'verified',
      verifiedAs: 'nothing-held',
      runId: 'run-1',
      backfilledAt: BACKFILLED_AT,
    });
  });

  it('a check plan without systems and without unchecked entries verifies with an empty result', async () => {
    const id = await seed(A);
    const empty: BaselineCheckPlan = { ...CHECK, systems: [] };

    await expect(store.recordCheck(A, id, empty, result([]), 'run-1')).resolves.toBe('verified');
    await expect(store.recordCheck(A, id, empty, null, 'run-1')).rejects.toThrow(/result/);
  });

  it('a check with findings stores them as pending-review and leaves backfilledAt', async () => {
    const id = await seed(A);
    const held = [finding('g-1')];

    await expect(store.recordCheck(A, id, CHECK, result(held), 'run-1')).resolves.toBe(
      'pending-review',
    );

    expect((await baselineOf(A, id))?.backfilledAt).toEqual(BACKFILLED_AT);
    expect(await recordOf(A, id)).toMatchObject({ status: 'pending-review', findings: held });
    expect(audit.log).not.toHaveBeenCalled();
  });

  it('a system that could not be read keeps the baseline unverified', async () => {
    const id = await seed(A);
    const unread = [{ system: 'okta', reason: 'Okta answered 503' }];

    await expect(store.recordCheck(A, id, CHECK, result([], unread), 'run-1')).resolves.toBe(
      'incomplete',
    );

    expect((await baselineOf(A, id))?.backfilledAt).toEqual(BACKFILLED_AT);
    expect(await recordOf(A, id)).toMatchObject({ status: 'incomplete', unchecked: unread });
  });

  it('skips with the reason and deletes the record of an identity that is gone', async () => {
    const id = await seed(A);
    await expect(
      store.recordCheck(A, id, { outcome: 'skip', reason: 'A service account.' }, null, 'run-1'),
    ).resolves.toBe('skipped');
    expect(await recordOf(A, id)).toMatchObject({
      status: 'skipped',
      reason: 'A service account.',
    });

    await expect(store.recordCheck(A, id, { outcome: 'gone' }, null, 'run-2')).resolves.toBe(
      'gone',
    );
    expect(await recordOf(A, id)).toBeNull();
  });

  it('the same check recorded twice leaves one record', async () => {
    const id = await seed(A);
    await store.recordCheck(A, id, CHECK, result([finding('g-1')]), 'run-1');
    await store.recordCheck(A, id, CHECK, result([finding('g-1')]), 'run-2');

    await expect(
      withTenantContext(A, () => records.countDocuments({ tenantId: A, identityId: id }).exec()),
    ).resolves.toBe(1);
    expect((await recordOf(A, id))?.runId).toBe('run-2');
  });

  it('a pass does not overwrite a record whose decision is being applied', async () => {
    const id = await seed(A);
    await store.recordCheck(A, id, CHECK, result([finding('g-1')]), 'run-1');
    await store.claimDecision(A, id, {
      checkedAt: await seenAt(A, id),
      by: 'admin',
      at: new Date(),
      remove: [ref(finding('g-1'))],
    });

    for (const [plan, res] of [
      [CHECK, result([])],
      [{ outcome: 'skip', reason: 'x' }, null],
      [{ outcome: 'gone' }, null],
    ] as Array<[BaselineCheckPlan, BaselineCheckResult | null]>) {
      await expect(store.recordCheck(A, id, plan, res, 'run-2')).resolves.toBe('removing');
    }

    expect(await recordOf(A, id)).toMatchObject({
      status: 'removing',
      runId: 'run-1',
      findings: [finding('g-1')],
    });
    expect((await baselineOf(A, id))?.backfilledAt).toEqual(BACKFILLED_AT);
  });

  it('a verified baseline writes ACCESS_BASELINE_VERIFIED with who and how, and one timeline entry titled Access baseline verified', async () => {
    const id = await seed(A);

    await store.recordCheck(A, id, CHECK, result([]), 'run-1');
    // A second pass finds the record verified and the marker gone: nothing more is written
    await store.recordCheck(A, id, CHECK, result([]), 'run-2');

    expect(audit.log).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'ACCESS_BASELINE_VERIFIED',
        actor: 'system:baseline-verification',
        resourceType: 'identity',
        resourceId: id,
        tenantId: A,
        eventId: `access-baseline-verified:${id}`,
        payload: {
          metadata: expect.objectContaining({
            by: 'system:baseline-verification',
            as: 'nothing-held',
          }),
        },
      }),
    );
    expect(timeline.recordEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: id,
        type: 'WORKFLOW_COMPLETED',
        title: 'Access baseline verified',
        actor: 'system:baseline-verification',
        metadata: expect.objectContaining({ workflow: 'baseline-verification' }),
        eventId: `access-baseline-verified:${id}`,
      }),
    );
    // Each write is keyed by the event id, so a repeat cannot add a second entry
    for (const call of [...audit.log.mock.calls, ...timeline.recordEvent.mock.calls]) {
      expect(call[0].eventId).toBe(`access-baseline-verified:${id}`);
    }
  });

  it('claimDecision refuses a removal that is not among the stored findings and answers the rest as kept', async () => {
    const id = await seed(A);
    const [a, b, c] = [finding('g-a'), finding('g-b'), finding('g-c')];
    await store.recordCheck(A, id, CHECK, result([a, b, c]), 'run-1');

    await expect(
      store.claimDecision(A, id, {
        checkedAt: await seenAt(A, id),
        by: 'admin',
        at: new Date(),
        remove: [ref(finding('g-x'))],
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect((await recordOf(A, id))?.status).toBe('pending-review');

    const claimed = await store.claimDecision(A, id, {
      checkedAt: await seenAt(A, id),
      by: 'admin',
      at: new Date(),
      comment: 'left Sales',
      remove: [{ ...ref(a), nativeId: 'G-A' }],
    });
    expect(claimed).toEqual({ remove: [ref(a)], keep: [ref(b), ref(c)] });
    expect((await recordOf(A, id))?.decision).toMatchObject({
      by: 'admin',
      comment: 'left Sales',
      remove: [ref(a)],
      keep: [ref(b), ref(c)],
    });
  });

  it('claimDecision refuses a decision made on a list a later check replaced, so no finding nobody saw is kept', async () => {
    const id = await seed(A);
    const [a, b, c] = [finding('g-a'), finding('g-b'), finding('g-c')];
    await store.recordCheck(A, id, CHECK, result([a, b]), 'run-1');
    // The list the admin is looking at came from a check an hour ago
    await withTenantContext(A, () =>
      records
        .updateOne(
          { tenantId: A, identityId: id },
          { $set: { checkedAt: new Date(Date.now() - 3_600_000) } },
        )
        .exec(),
    );
    const seen = await seenAt(A, id);
    // A new pass replaces the findings the admin is looking at
    await store.recordCheck(A, id, CHECK, result([a, c]), 'run-2');

    const stale = store.claimDecision(A, id, {
      by: 'admin',
      at: new Date(),
      remove: [ref(a)],
      checkedAt: seen,
    });
    await expect(stale).rejects.toBeInstanceOf(ConflictException);
    await expect(stale).rejects.toThrow(
      'The findings of this identity changed since they were listed. Review them again.',
    );
    const record = await recordOf(A, id);
    expect(record?.status).toBe('pending-review');
    expect(record).not.toHaveProperty('decision');

    // Decided on the list as it is now: c is kept because the admin saw it
    const claimed = await store.claimDecision(A, id, {
      by: 'admin',
      at: new Date(),
      remove: [ref(a)],
      checkedAt: await seenAt(A, id),
    });
    expect(claimed).toEqual({ remove: [ref(a)], keep: [ref(c)] });
  });

  it('claimDecision moves pending-review to removing once: a second claim is refused and writes nothing', async () => {
    const id = await seed(A);
    await store.recordCheck(A, id, CHECK, result([finding('g-1')]), 'run-1');
    const first = new Date('2026-12-01T10:00:00Z');
    await store.claimDecision(A, id, {
      checkedAt: await seenAt(A, id),
      by: 'admin-1',
      at: first,
      remove: [],
    });

    await expect(
      store.claimDecision(A, id, {
        checkedAt: await seenAt(A, id),
        by: 'admin-2',
        at: new Date(),
        remove: [],
      }),
    ).rejects.toBeInstanceOf(ConflictException);
    expect((await recordOf(A, id))?.decision).toMatchObject({ by: 'admin-1', at: first });
    await expect(store.openDecision(A, id)).resolves.toEqual({ at: first });
  });

  it("claimDecision takes over a removing record only with that record's decision time", async () => {
    const id = await seed(A);
    await store.recordCheck(A, id, CHECK, result([finding('g-1')]), 'run-1');
    const first = new Date('2026-12-01T10:00:00Z');
    await store.claimDecision(A, id, {
      checkedAt: await seenAt(A, id),
      by: 'admin-1',
      at: first,
      remove: [],
    });

    await expect(
      store.claimDecision(
        A,
        id,
        { checkedAt: await seenAt(A, id), by: 'admin-2', at: new Date(), remove: [] },
        new Date('2026-12-01T09:00:00Z'),
      ),
    ).rejects.toBeInstanceOf(ConflictException);
    const later = new Date('2026-12-01T11:00:00Z');
    await store.claimDecision(
      A,
      id,
      { checkedAt: await seenAt(A, id), by: 'admin-2', at: later, remove: [] },
      first,
    );
    expect((await recordOf(A, id))?.decision).toMatchObject({ by: 'admin-2', at: later });
  });

  it('releaseDecision puts back only the decision it is given', async () => {
    const id = await seed(A);
    await store.recordCheck(A, id, CHECK, result([finding('g-1')]), 'run-1');
    const at = new Date('2026-12-01T10:00:00Z');
    await store.claimDecision(A, id, {
      checkedAt: await seenAt(A, id),
      by: 'admin',
      at,
      remove: [],
    });

    await store.releaseDecision(A, id, new Date('2026-12-01T09:00:00Z'));
    expect((await recordOf(A, id))?.status).toBe('removing');

    await store.releaseDecision(A, id, at);
    const record = await recordOf(A, id);
    expect(record?.status).toBe('pending-review');
    expect(record).not.toHaveProperty('decision');
    await expect(store.openDecision(A, id)).resolves.toBeNull();
  });

  const outcome = (over: Partial<BaselineRemovalOutcome> = {}): BaselineRemovalOutcome => ({
    plan: CHECK,
    fresh: result([]),
    removed: [],
    keep: [],
    failures: [],
    decidedBy: 'admin@acme.test',
    ...over,
  });

  it('settle that runs right after the claim ends in the settled status, never in removing', async () => {
    const id = await seed(A);
    const [a, b] = [finding('g-a'), finding('g-b')];
    await store.recordCheck(A, id, CHECK, result([a, b]), 'run-1');
    const { remove, keep } = await store.claimDecision(A, id, {
      checkedAt: await seenAt(A, id),
      by: 'admin@acme.test',
      at: new Date(),
      remove: [ref(a)],
    });

    const status = await store.settle(
      A,
      id,
      outcome({ fresh: result([a, b]), removed: remove, keep }),
      'wf-1',
    );

    expect(status).toBe('verified');
    const record = await recordOf(A, id);
    expect(record?.status).toBe('verified');
    expect(record).not.toHaveProperty('decision');
    expect(record?.lastRemoval).toMatchObject({ workflowId: 'wf-1', removed: [ref(a)] });
  });

  it('settle verifies when every finding was removed or kept, and returns to pending-review when the fresh check found another', async () => {
    const id = await seed(A);
    const [a, b, c] = [finding('g-a'), finding('g-b'), finding('g-c')];
    await store.recordCheck(A, id, CHECK, result([a, b]), 'run-1');
    await store.claimDecision(A, id, {
      checkedAt: await seenAt(A, id),
      by: 'admin@acme.test',
      at: new Date(),
      remove: [ref(a)],
    });

    // The fresh check found c, which nobody decided
    await expect(
      store.settle(
        A,
        id,
        outcome({ fresh: result([a, b, c]), removed: [ref(a)], keep: [ref(b)] }),
        'wf-1',
      ),
    ).resolves.toBe('pending-review');
    expect(await recordOf(A, id)).toMatchObject({
      status: 'pending-review',
      findings: [b, c],
      kept: [ref(b)],
    });
    expect((await baselineOf(A, id))?.backfilledAt).toEqual(BACKFILLED_AT);

    // The next decision keeps c: everything is removed or kept
    await store.claimDecision(A, id, {
      checkedAt: await seenAt(A, id),
      by: 'admin@acme.test',
      at: new Date(),
      remove: [],
    });
    await expect(
      store.settle(A, id, outcome({ fresh: result([b, c]), keep: [ref(c)] }), 'wf-2'),
    ).resolves.toBe('verified');
    const record = await recordOf(A, id);
    expect(record?.kept).toEqual([ref(b), ref(c)]);
    expect(record?.verifiedAs).toBe('kept');
    expect((await baselineOf(A, id))?.backfillVerified).toMatchObject({
      by: 'admin@acme.test',
      as: 'kept',
    });
    expect(audit.log).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'ACCESS_BASELINE_VERIFIED', actor: 'admin@acme.test' }),
    );
  });

  it('settle after a failed removal keeps the baseline unverified and stores the reason', async () => {
    const id = await seed(A);
    const a = finding('g-a', { system: 'okta', connector: 'okta' });
    await store.recordCheck(A, id, CHECK, result([a]), 'run-1');
    await store.claimDecision(A, id, {
      checkedAt: await seenAt(A, id),
      by: 'admin@acme.test',
      at: new Date(),
      remove: [ref(a)],
    });
    const failures = [{ system: 'okta', reason: 'Okta group g-a is of type APP_GROUP' }];

    await expect(
      store.settle(A, id, outcome({ fresh: result([a]), failures }), 'wf-1'),
    ).resolves.toBe('pending-review');

    const record = await recordOf(A, id);
    expect(record).toMatchObject({
      status: 'pending-review',
      reason: expect.stringContaining('APP_GROUP'),
      lastRemoval: { workflowId: 'wf-1', failures },
    });
    expect((await baselineOf(A, id))?.backfilledAt).toEqual(BACKFILLED_AT);

    // The pipeline guard stopped a removal: no fresh check, back to review
    await store.claimDecision(A, id, {
      checkedAt: await seenAt(A, id),
      by: 'admin@acme.test',
      at: new Date(),
      remove: [],
    });
    await expect(
      store.settle(
        A,
        id,
        outcome({
          plan: null,
          fresh: null,
          failures: [{ system: 'pipeline', reason: 'The pipeline is paused.' }],
        }),
        'wf-2',
      ),
    ).resolves.toBe('pending-review');
  });

  it('a pass that started before a settle brings back no record of an identity verified meanwhile', async () => {
    const id = await seed(A);
    const a = finding('g-a');
    await store.recordCheck(A, id, CHECK, result([a]), 'run-1');
    await store.claimDecision(A, id, {
      checkedAt: await seenAt(A, id),
      by: 'admin@acme.test',
      at: new Date(),
      remove: [ref(a)],
    });
    await expect(
      store.settle(A, id, outcome({ fresh: result([a]), removed: [ref(a)] }), 'wf-1'),
    ).resolves.toBe('verified');

    // The pass planned this identity while it still carried the marker, and read a before the
    // removal: its record arrives after the settle
    await expect(store.recordCheck(A, id, CHECK, result([a]), 'run-2')).resolves.toBe('gone');

    expect(await recordOf(A, id)).toMatchObject({ status: 'verified', verifiedAs: 'removed' });
    expect((await recordOf(A, id))?.runId).toBe('run-1');
    expect(await baselineOf(A, id)).not.toHaveProperty('backfilledAt');

    // An identity without the marker and without a record gets none
    const unmarked = await seed(A, { backfilled: false });
    await expect(store.recordCheck(A, unmarked, CHECK, result([a]), 'run-2')).resolves.toBe('gone');
    expect(await recordOf(A, unmarked)).toBeNull();
  });

  it("another tenant's record is not found", async () => {
    const id = await seed(B);
    await store.recordCheck(B, id, CHECK, result([finding('g-1')]), 'run-1');

    await expect(store.listBackfilled(A, null, 10)).resolves.toEqual([]);
    await expect(
      store.claimDecision(A, id, {
        by: 'admin',
        at: new Date(),
        remove: [],
        checkedAt: await seenAt(B, id),
      }),
    ).rejects.toBeInstanceOf(ConflictException);
    await expect(store.openDecision(A, id)).resolves.toBeNull();
    expect((await recordOf(B, id))?.status).toBe('pending-review');
    // A check recorded under tenant A for B's identity cannot verify B's baseline
    await store.recordCheck(A, id, CHECK, result([]), 'run-2');
    expect((await baselineOf(B, id))?.backfilledAt).toEqual(BACKFILLED_AT);
  });

  it("summaryOf answers one identity's status, its findings awaiting a decision and the check time", async () => {
    const id = await seed(A);
    await expect(store.summaryOf(A, id)).resolves.toBeNull();
    const [a, b] = [finding('g-a'), finding('g-b')];
    await store.recordCheck(A, id, CHECK, result([a, b]), 'run-1');
    const at = new Date();
    await store.claimDecision(A, id, {
      checkedAt: await seenAt(A, id),
      by: 'admin',
      at,
      remove: [ref(a)],
    });
    await store.settle(
      A,
      id,
      {
        plan: CHECK,
        fresh: result([a, b, finding('g-c')]),
        removed: [ref(a)],
        keep: [ref(b)],
        failures: [],
        decidedBy: 'admin',
      },
      'wf-1',
    );

    const summary = await store.summaryOf(A, id);

    // b was kept, so only the new finding c awaits a decision
    expect(summary).toEqual({ status: 'pending-review', findings: 1, checkedAt: expect.any(Date) });
    await expect(store.summaryOf(B, id)).resolves.toBeNull();
  });

  it('the overview counts the marked identities and pages the records that still need the check', async () => {
    const pending = await seed(A);
    const verified = await seed(A);
    await seed(A); // marked, never checked
    await store.recordCheck(A, pending, CHECK, result([finding('g-1')]), 'run-1');
    await store.recordCheck(A, verified, CHECK, result([]), 'run-1');

    const overview = await store.overview(A, {});

    expect(overview.unverified).toBe(2);
    expect(overview.counts).toEqual({ 'pending-review': 1, verified: 1 });
    expect(overview.total).toBe(1);
    expect(overview.items).toEqual([
      expect.objectContaining({
        identityId: pending,
        displayName: expect.stringContaining('Ada'),
        email: expect.stringContaining('@acme.test'),
        status: 'pending-review',
        findings: [finding('g-1')],
      }),
    ]);
    const done = await store.overview(A, { status: 'verified' });
    expect(done.items.map((i) => i.identityId)).toEqual([verified]);
  });
});
