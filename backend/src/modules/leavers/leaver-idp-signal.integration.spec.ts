/**
 * Leaver events an identity provider's deactivation (SCIM) raises, on in-memory MongoDB with the
 * tenant plugin: raising one from the marker the SCIM update stored (LeaverIdpSignalService, its
 * handler and the sweep), the approval and its reactivation check, a retried start, a rejection,
 * and an HR sync that reports the same person. Starting the offboarding is the
 * IDENTITY_OFFBOARD_REQUESTED event, stubbed as in leaver-detection.integration.spec.ts.
 */
import { Test, TestingModule } from '@nestjs/testing';
import { MongooseModule, getConnectionToken, getModelToken } from '@nestjs/mongoose';
import { closeTestDb, testDbUri } from '@testing/test-db';
import mongoose, { Connection, Model } from 'mongoose';
import { tenantPlugin } from '@infrastructure/multi-tenancy/tenant.plugin';
import { withTenantContext } from '@infrastructure/multi-tenancy/tenant-context.helper';
import { DomainEventEmitterService } from '@infrastructure/events/event-emitter.service';
import { DomainEventType } from '@infrastructure/events/event-types';
import type { HrSyncCompletedPayload } from '@infrastructure/events/event-payloads';
import { Identity, IdentitySchema, IdentityDocument } from '../identity/schemas/identity.schema';
import { LeaverPolicy, LeaverPolicySchema } from './schemas/leaver-policy.schema';
import { LeaverEvent, LeaverEventSchema, LeaverEventDocument } from './schemas/leaver-event.schema';
import { LeaverBatch, LeaverBatchSchema, LeaverBatchDocument } from './schemas/leaver-batch.schema';
import { HrSyncRun, HrSyncRunSchema } from './schemas/hr-sync-run.schema';
import { OffboardingRecord, OffboardingRecordSchema } from './schemas/offboarding-record.schema';
import { LeaverPolicyService } from './leaver-policy.service';
import { LeaverDetectionService } from './leaver-detection.service';
import { LEAVER_SYSTEM_ACTOR, LeaverExecutionService } from './leaver-execution.service';
import { LeaverBatchService } from './leaver-batch.service';
import { leaverEventKey } from './leaver-signals';
import { LeaverIdpSignalService } from './leaver-idp-signal.service';
import { LeaverIdpSignalHandler } from './leaver-idp-signal.handler';
import { LeaverIdpSweepService } from './leaver-idp-sweep.service';
import { TenantStatusService } from '@infrastructure/multi-tenancy/tenant-status.service';

mongoose.plugin(tenantPlugin);

const A = 'tenant-a';
const B = 'tenant-b';
const SOURCE = 'csv-hr';
const IDP = 'scim-inbound';
const DAY = 24 * 60 * 60 * 1000;

describe('Leaver events of an IdP deactivation (MongoDB)', () => {
  let moduleRef: TestingModule;
  let detection: LeaverDetectionService;
  let execution: LeaverExecutionService;
  let batches: LeaverBatchService;
  let signal: LeaverIdpSignalService;
  let handler: LeaverIdpSignalHandler;
  let sweep: LeaverIdpSweepService;
  let identityModel: Model<IdentityDocument>;
  let eventModel: Model<LeaverEventDocument>;
  let batchModel: Model<LeaverBatchDocument>;
  let clock: number;
  const events = {
    emit: jest.fn(),
    emitAndWait: jest.fn(),
  };
  const tenantStatus = { isActive: jest.fn() };

  /** Offboarding requests the stubbed handler received: [identityId, reason]. */
  function offboardRequests(): Array<[string, string]> {
    return events.emitAndWait.mock.calls
      .filter(([type]) => type === DomainEventType.IDENTITY_OFFBOARD_REQUESTED)
      .map(([, id, payload]) => [id as string, (payload as { reason: string }).reason]);
  }

  function emitted(type: DomainEventType): unknown[][] {
    return events.emit.mock.calls.filter(([t]) => t === type);
  }

  /**
   * The approved batch once the starts that run after the approval answered are done: polls the
   * batch until it records its startedCount. No time passes between reads: each read is a round
   * trip to MongoDB, which lets the starts (database writes and the stubbed start) move on.
   */
  async function afterStarts(tenantId: string, batchId: string) {
    for (let i = 0; i < 1000; i++) {
      const listed = await withTenantContext(tenantId, () => batches.list('approved'));
      const batch = listed.find((b) => b.id === batchId);
      if (batch?.startedCount !== undefined) return batch;
      await new Promise((resolve) => setImmediate(resolve));
    }
    throw new Error(`The offboarding starts of batch ${batchId} did not finish`);
  }

  interface SeedOptions {
    status?: string;
    /** Kill switch on, holding this status (null: none; undefined: no held status on record). */
    killSwitch?: { held?: string | null };
    /** An HR source record (the person is HR-fed as well). */
    hr?: { hrStatus?: string };
    /** A deactivation the SCIM update stored (metadata.idpDeactivation) at this time. */
    mark?: Date;
  }

  async function seed(tenantId: string, name: string, options: SeedOptions = {}): Promise<string> {
    return withTenantContext(tenantId, async () => {
      const doc = await identityModel.create({
        tenantId,
        profile: {
          firstName: name,
          lastName: 'Test',
          email: `${name}@corp.example`,
          status: options.killSwitch ? 'SUSPENDED' : (options.status ?? 'INACTIVE'),
        },
        ...(options.killSwitch ? { controls: { isLoginDisabled: true } } : {}),
        sources: options.hr
          ? [
              {
                sourceName: SOURCE,
                externalId: name,
                lastSync: new Date(clock),
                rawData: {
                  status: 'ACTIVE',
                  ...(options.hr.hrStatus
                    ? { customAttributes: { hrStatus: options.hr.hrStatus } }
                    : {}),
                },
              },
            ]
          : [],
        metadata: {
          ...(options.hr ? { primaryHrSource: SOURCE } : {}),
          ...(options.killSwitch && options.killSwitch.held !== undefined
            ? { statusUnderKillSwitch: options.killSwitch.held }
            : {}),
          ...(options.mark ? { idpDeactivation: { at: options.mark, operation: 'patch' } } : {}),
        },
      });
      return String(doc._id);
    });
  }

  async function seedActive(tenantId: string, count: number): Promise<string[]> {
    const ids: string[] = [];
    for (let i = 0; i < count; i++) {
      ids.push(await seed(tenantId, `p${i}`, { status: 'ACTIVE', hr: {} }));
    }
    return ids;
  }

  /** A pending IdP batch of one, as the SCIM signal leaves it; `status` of its event. */
  async function seedIdpBatch(
    tenantId: string,
    identityId: string,
    status: 'pending-approval' | 'queued' | 'rejected' = 'pending-approval',
  ): Promise<{ batchId: string; eventId: string }> {
    const at = new Date(clock);
    return withTenantContext(tenantId, async () => {
      const batch = await batchModel.create({
        tenantId,
        sourceName: IDP,
        status: { 'pending-approval': 'pending', queued: 'approved', rejected: 'rejected' }[status],
        identityCount: 1,
        allowance: 0,
        activeIdentityCount: 1,
        reasonCounts: { 'idp-deactivated': 1 },
      });
      const event = await eventModel.create({
        tenantId,
        identityId,
        sourceName: IDP,
        reason: 'idp-deactivated',
        eventKey: leaverEventKey(IDP, { reason: 'idp-deactivated', evidence: at.toISOString() }),
        effectiveDate: at,
        status,
        open: status !== 'rejected',
        batchId: String(batch._id),
        detectedAt: at,
      });
      return { batchId: String(batch._id), eventId: String(event._id) };
    });
  }

  async function storedEvent(tenantId: string, eventId: string) {
    return withTenantContext(tenantId, () => eventModel.findById(eventId).lean().exec());
  }

  async function storedEvents(tenantId: string) {
    return withTenantContext(tenantId, () => eventModel.find({}).lean().exec());
  }

  async function markOf(tenantId: string, identityId: string) {
    const doc = (await withTenantContext(tenantId, () =>
      identityModel.findOne({ _id: identityId }).lean().exec(),
    )) as { metadata?: { idpDeactivation?: { at: Date; operation: string } } } | null;
    return doc?.metadata?.idpDeactivation;
  }

  /** The SCIM update storing a deactivation (again) at `at`. */
  async function setMark(tenantId: string, identityId: string, at: Date) {
    await withTenantContext(tenantId, () =>
      identityModel
        .updateOne(
          { _id: identityId },
          {
            $set: {
              'profile.status': 'INACTIVE',
              'metadata.idpDeactivation': { at, operation: 'patch' },
            },
          },
        )
        .exec(),
    );
  }

  /** One full sync of SOURCE that delivers every identity in `present`. */
  async function sync(tenantId: string, present: string[]) {
    clock += 60 * 60 * 1000;
    const startedAt = new Date(clock);
    await withTenantContext(tenantId, () =>
      identityModel
        .updateMany(
          { tenantId, _id: { $in: present }, 'sources.sourceName': SOURCE },
          { $set: { 'sources.$.lastSync': new Date(clock + 1000) } },
        )
        .exec(),
    );
    const payload: HrSyncCompletedPayload = {
      connectorName: 'csv-hr',
      sourceName: SOURCE,
      startedAt: startedAt.toISOString(),
      completedAt: new Date(clock + 2000).toISOString(),
      fetched: present.length,
      skipped: 0,
      ingested: present.length,
      errorCount: 0,
    };
    return withTenantContext(tenantId, () => detection.evaluateSync(tenantId, payload));
  }

  beforeAll(async () => {
    moduleRef = await Test.createTestingModule({
      imports: [
        MongooseModule.forRoot(testDbUri()),
        MongooseModule.forFeature([
          { name: Identity.name, schema: IdentitySchema },
          { name: LeaverPolicy.name, schema: LeaverPolicySchema },
          { name: LeaverEvent.name, schema: LeaverEventSchema },
          { name: LeaverBatch.name, schema: LeaverBatchSchema },
          { name: HrSyncRun.name, schema: HrSyncRunSchema },
          { name: OffboardingRecord.name, schema: OffboardingRecordSchema },
        ]),
      ],
      providers: [
        LeaverPolicyService,
        LeaverDetectionService,
        LeaverExecutionService,
        LeaverBatchService,
        LeaverIdpSignalService,
        LeaverIdpSignalHandler,
        LeaverIdpSweepService,
        { provide: TenantStatusService, useValue: tenantStatus },
        { provide: DomainEventEmitterService, useValue: events },
      ],
    }).compile();
    detection = moduleRef.get(LeaverDetectionService);
    execution = moduleRef.get(LeaverExecutionService);
    batches = moduleRef.get(LeaverBatchService);
    signal = moduleRef.get(LeaverIdpSignalService);
    handler = moduleRef.get(LeaverIdpSignalHandler);
    sweep = moduleRef.get(LeaverIdpSweepService);
    identityModel = moduleRef.get(getModelToken(Identity.name));
    eventModel = moduleRef.get(getModelToken(LeaverEvent.name));
    batchModel = moduleRef.get(getModelToken(LeaverBatch.name));
    await eventModel.syncIndexes();
  });

  afterAll(async () => {
    await moduleRef.close();
    await closeTestDb();
  });

  beforeEach(async () => {
    const connection = moduleRef.get<Connection>(getConnectionToken());
    for (const collection of Object.values(connection.collections)) {
      await collection.deleteMany({});
    }
    clock = Date.now() - 30 * DAY;
    events.emit.mockReset();
    events.emitAndWait.mockReset();
    tenantStatus.isActive.mockReset();
    tenantStatus.isActive.mockResolvedValue(true);
    events.emitAndWait.mockImplementation(
      async (type: DomainEventType, id: string, _payload: unknown, opts: { tenantId: string }) =>
        type === DomainEventType.IDENTITY_OFFBOARD_REQUESTED
          ? [undefined, `t-${opts.tenantId}-offboard-${id}`]
          : [],
    );
  });

  describe('approval', () => {
    it('approving offboards the person with reason leaver:idp-deactivated', async () => {
      const ida = await seed(A, 'ida');
      const { batchId } = await seedIdpBatch(A, ida);

      await withTenantContext(A, () => batches.approve(batchId, 'admin@corp.example'));
      const decided = await afterStarts(A, batchId);

      expect(decided.startedCount).toBe(1);
      expect(offboardRequests()).toEqual([[ida, 'leaver:idp-deactivated']]);
      const [started] = emitted(DomainEventType.LEAVER_OFFBOARDING_STARTED);
      expect(started[2]).toEqual(
        expect.objectContaining({ identityId: ida, reason: 'idp-deactivated', batchId }),
      );
    });

    it('a person the IdP reactivated before the approval is not offboarded', async () => {
      const ida = await seed(A, 'ida');
      const { batchId } = await seedIdpBatch(A, ida);
      await withTenantContext(A, () =>
        identityModel.updateOne({ _id: ida }, { $set: { 'profile.status': 'ACTIVE' } }).exec(),
      );

      const answer = await withTenantContext(A, () =>
        batches.approve(batchId, 'admin@corp.example'),
      );

      expect(answer.items).toEqual([
        expect.objectContaining({
          identityId: ida,
          status: 'superseded',
          closeReason: 'Reactivated by the identity provider before the approval',
        }),
      ]);
      expect((await afterStarts(A, batchId)).startedCount).toBe(0);
      expect(offboardRequests()).toEqual([]);
    });

    it('the same holds under the kill switch, where the held status says active', async () => {
      const ida = await seed(A, 'ida', { killSwitch: { held: 'ACTIVE' } });
      const { batchId } = await seedIdpBatch(A, ida);

      const answer = await withTenantContext(A, () =>
        batches.approve(batchId, 'admin@corp.example'),
      );

      expect(answer.items[0]).toEqual(
        expect.objectContaining({
          status: 'superseded',
          closeReason: 'Reactivated by the identity provider before the approval',
        }),
      );
      expect((await afterStarts(A, batchId)).startedCount).toBe(0);
      expect(offboardRequests()).toEqual([]);
    });

    it('a person the IdP reactivated between the approval and a retried start is not offboarded', async () => {
      const ida = await seed(A, 'ida');
      const { batchId, eventId } = await seedIdpBatch(A, ida);
      events.emitAndWait.mockRejectedValueOnce(new Error('Temporal is down'));

      await withTenantContext(A, () => batches.approve(batchId, 'admin@corp.example'));
      expect((await afterStarts(A, batchId)).startedCount).toBe(0);
      expect(await storedEvent(A, eventId)).toEqual(
        expect.objectContaining({ status: 'queued', startError: 'Temporal is down' }),
      );

      await withTenantContext(A, () =>
        identityModel.updateOne({ _id: ida }, { $set: { 'profile.status': 'ACTIVE' } }).exec(),
      );
      const started = await withTenantContext(A, () =>
        execution.startQueued(A, { sourceName: IDP }),
      );

      expect(started).toBe(0);
      expect(offboardRequests()).toHaveLength(1); // the failed attempt only
      expect(await storedEvent(A, eventId)).toEqual(
        expect.objectContaining({
          status: 'superseded',
          open: false,
          closeReason: 'Reactivated by the identity provider before the offboarding started',
        }),
      );
      expect(emitted(DomainEventType.LEAVER_OFFBOARDING_STARTED)).toEqual([]);
    });

    it('rejecting offboards nobody', async () => {
      const ida = await seed(A, 'ida');
      const { batchId, eventId } = await seedIdpBatch(A, ida);

      const answer = await withTenantContext(A, () =>
        batches.reject(batchId, 'admin@corp.example', 'IdP misfire'),
      );

      expect(answer.status).toBe('rejected');
      expect(await storedEvent(A, eventId)).toEqual(
        expect.objectContaining({ status: 'rejected', open: false }),
      );
      expect(offboardRequests()).toEqual([]);
    });
  });

  describe('an HR sync that reports the same person', () => {
    it('HR reporting a person with a pending IdP deactivation offboards them under the policy', async () => {
      const active = await seedActive(A, 40);
      const terry = await seed(A, 'terry', { hr: { hrStatus: 'Terminated' } });
      const { batchId, eventId } = await seedIdpBatch(A, terry);

      const summary = await sync(A, [...active, terry]);

      expect(summary).toEqual(expect.objectContaining({ detected: 1, started: 1 }));
      expect(await storedEvent(A, eventId)).toEqual(
        expect.objectContaining({
          status: 'superseded',
          open: false,
          closeReason: 'HR reported the person as a leaver',
        }),
      );
      const batch = await withTenantContext(A, () => batchModel.findById(batchId).lean().exec());
      expect(batch).toEqual(
        expect.objectContaining({
          status: 'rejected',
          decidedBy: LEAVER_SYSTEM_ACTOR,
          comment: 'Taken over by the HR leaver signal',
        }),
      );
      const rejected = emitted(DomainEventType.LEAVER_BATCH_REJECTED);
      expect(rejected).toHaveLength(1);
      expect(rejected[0][2]).toEqual({
        batchId,
        sourceName: IDP,
        identityCount: 1,
        comment: 'Taken over by the HR leaver signal',
      });
      expect(rejected[0][3]).toEqual({ tenantId: A, actor: LEAVER_SYSTEM_ACTOR });
      const hrEvent = await withTenantContext(A, () =>
        eventModel.findOne({ identityId: terry, sourceName: SOURCE }).lean().exec(),
      );
      expect(hrEvent).toEqual(expect.objectContaining({ reason: 'terminated', status: 'started' }));
      expect(offboardRequests()).toEqual([[terry, 'leaver:terminated']]);
    });

    it('an approved IdP deactivation waiting for its start is left to finish', async () => {
      const active = await seedActive(A, 40);
      const terry = await seed(A, 'terry', { hr: { hrStatus: 'Terminated' } });
      const { eventId } = await seedIdpBatch(A, terry, 'queued');

      const summary = await sync(A, [...active, terry]);

      expect(summary).toEqual(expect.objectContaining({ detected: 0, started: 0 }));
      expect(await storedEvent(A, eventId)).toEqual(expect.objectContaining({ status: 'queued' }));
      expect(
        await withTenantContext(A, () => eventModel.countDocuments({ identityId: terry }).exec()),
      ).toBe(1);
      expect(emitted(DomainEventType.LEAVER_BATCH_REJECTED)).toEqual([]);
    });

    it('HR reporting a person whose IdP batch was rejected offboards them', async () => {
      const active = await seedActive(A, 40);
      const terry = await seed(A, 'terry', { hr: { hrStatus: 'Terminated' } });
      await seedIdpBatch(A, terry, 'rejected');

      const summary = await sync(A, [...active, terry]);

      expect(summary).toEqual(expect.objectContaining({ detected: 1, started: 1 }));
      expect(offboardRequests()).toEqual([[terry, 'leaver:terminated']]);
      expect(emitted(DomainEventType.LEAVER_BATCH_REJECTED)).toEqual([]);
    });
  });

  describe('raising an IdP deactivation', () => {
    const raise = (tenantId: string, id: string) =>
      withTenantContext(tenantId, () => signal.raise(tenantId, id));

    it('an IdP deactivation opens a pending batch of one, starts nothing and clears its marker', async () => {
      await seedActive(A, 3);
      const at = new Date(clock);
      const ida = await seed(A, 'ida', { mark: at });

      expect(await raise(A, ida)).toBe('raised');

      const [batch] = await withTenantContext(A, () => batchModel.find({}).lean().exec());
      expect(batch).toEqual(
        expect.objectContaining({
          sourceName: IDP,
          status: 'pending',
          identityCount: 1,
          allowance: 0,
          activeIdentityCount: 4,
          reasonCounts: { 'idp-deactivated': 1 },
        }),
      );
      const [event] = await withTenantContext(A, () => eventModel.find({}).lean().exec());
      expect(event).toEqual(
        expect.objectContaining({
          identityId: ida,
          sourceName: IDP,
          reason: 'idp-deactivated',
          status: 'pending-approval',
          open: true,
          batchId: String(batch._id),
          effectiveDate: at,
          detectedAt: at,
        }),
      );
      const [paused] = emitted(DomainEventType.LEAVER_BATCH_PAUSED);
      expect(paused[2]).toEqual({
        batchId: String(batch._id),
        sourceName: IDP,
        identityCount: 1,
        limit: 0,
        activeIdentityCount: 4,
      });
      const [detected] = emitted(DomainEventType.LEAVER_DETECTED);
      expect(detected[2]).toEqual({
        identityId: ida,
        leaverEventId: String(event._id),
        reason: 'idp-deactivated',
        sourceName: IDP,
        effectiveDate: at.toISOString(),
        paused: true,
        batchId: String(batch._id),
      });
      expect(detected[3]).toEqual({ tenantId: A });
      expect(offboardRequests()).toEqual([]);
      expect(await markOf(A, ida)).toBeUndefined();
    });

    it("waits for approval whatever the tenant's mass-leaver allowance", async () => {
      await withTenantContext(A, () =>
        moduleRef.get(LeaverPolicyService).updatePolicy(
          {
            signals: { terminated: true, endDate: true, missingFromSource: true },
            terminatedStatuses: ['terminated'],
            missingSyncThreshold: 3,
            massLeaverMaxCount: 100,
            massLeaverMaxPercent: 100,
            massLeaverMinCount: 100,
            timezone: 'UTC',
          },
          'admin@corp.example',
        ),
      );
      const ida = await seed(A, 'ida', { mark: new Date(clock) });

      expect(await raise(A, ida)).toBe('raised');

      expect(await storedEvents(A)).toEqual([
        expect.objectContaining({ status: 'pending-approval' }),
      ]);
      expect(offboardRequests()).toEqual([]);
    });

    it('the same deactivation raised twice leaves one batch', async () => {
      const at = new Date(clock);
      const ida = await seed(A, 'ida', { mark: at });

      expect(await raise(A, ida)).toBe('raised');
      // The marker written back (a concurrent save of an older copy): the event by its key
      await setMark(A, ida, at);
      expect(await raise(A, ida)).toBe('known');

      expect(await withTenantContext(A, () => batchModel.countDocuments({}).exec())).toBe(1);
      expect(await storedEvents(A)).toHaveLength(1);
      expect(await markOf(A, ida)).toBeUndefined();
      expect(emitted(DomainEventType.LEAVER_DETECTED)).toHaveLength(1);
    });

    it('two raises at the same moment leave one batch and one event', async () => {
      const ida = await seed(A, 'ida', { mark: new Date(clock) });

      const outcomes = await Promise.all([raise(A, ida), raise(A, ida), raise(A, ida)]);

      expect(outcomes.filter((o) => o === 'raised')).toHaveLength(1);
      const stored = await storedEvents(A);
      expect(stored).toHaveLength(1);
      const batchesLeft = await withTenantContext(A, () => batchModel.find({}).lean().exec());
      expect(batchesLeft.map((b) => String(b._id))).toEqual([stored[0].batchId]);
    });

    it("raises nothing for a person with an open leaver event, HR's or its own", async () => {
      const hr = await seed(A, 'hr', { mark: new Date(clock) });
      await withTenantContext(A, () =>
        eventModel.create({
          tenantId: A,
          identityId: hr,
          sourceName: SOURCE,
          reason: 'terminated',
          eventKey: 'csv-hr:terminated:terminated|',
          status: 'queued',
          open: true,
          detectedAt: new Date(clock),
        }),
      );
      const own = await seed(A, 'own');
      await seedIdpBatch(A, own);
      clock += 60_000;
      await setMark(A, own, new Date(clock));

      expect(await raise(A, hr)).toBe('in-offboarding');
      expect(await raise(A, own)).toBe('in-offboarding');

      expect(await withTenantContext(A, () => batchModel.countDocuments({}).exec())).toBe(1);
      expect(await markOf(A, hr)).toBeUndefined();
      expect(await markOf(A, own)).toBeUndefined();
    });

    it('raises nothing for a person whose leaver offboarding is running', async () => {
      const ida = await seed(A, 'ida', { mark: new Date(clock) });
      await withTenantContext(A, () =>
        eventModel.create({
          tenantId: A,
          identityId: ida,
          sourceName: SOURCE,
          reason: 'terminated',
          eventKey: 'csv-hr:terminated:terminated|',
          status: 'started',
          open: false,
          workflowId: `t-${A}-offboard-${ida}`,
          detectedAt: new Date(clock),
        }),
      );

      expect(await raise(A, ida)).toBe('in-offboarding');
      expect(await withTenantContext(A, () => batchModel.countDocuments({}).exec())).toBe(0);
    });

    it('raises nothing for a person whose offboarding already ran and left a failed target', async () => {
      // DELETE /identity/:id offboarded them; a target failed, so the Golden Record is suspended
      // (kill switch, holding ACTIVE); then the identity provider deactivates them
      const ida = await seed(A, 'ida', {
        killSwitch: { held: 'INACTIVE' },
        mark: new Date(clock),
      });
      await withTenantContext(A, () =>
        moduleRef.get<Model<unknown>>(getModelToken(OffboardingRecord.name)).create({
          tenantId: A,
          workflowId: `t-${A}-offboard-${ida}`,
          identityId: ida,
          status: 'partial-failure',
          hubStatus: 'suspended',
          systems: [{ system: 'github', outcome: 'failed', reason: 'accepted invitation' }],
          finishedAt: new Date(clock),
        }),
      );

      expect(await raise(A, ida)).toBe('in-offboarding');
      expect(await withTenantContext(A, () => batchModel.countDocuments({}).exec())).toBe(0);
      expect(await storedEvents(A)).toEqual([]);
      expect(await markOf(A, ida)).toBeUndefined();
    });

    it('raises nothing for a deleted identity or one that is active again', async () => {
      const deleted = await seed(A, 'deleted', { mark: new Date(clock) });
      await withTenantContext(A, () =>
        identityModel.updateOne({ _id: deleted }, { $set: { deletedAt: new Date() } }).exec(),
      );
      const active = await seed(A, 'active', { status: 'ACTIVE', mark: new Date(clock) });
      const held = await seed(A, 'held', { killSwitch: { held: 'ACTIVE' }, mark: new Date(clock) });

      expect(await raise(A, deleted)).toBe('nothing-owed');
      expect(await raise(A, active)).toBe('active-again');
      expect(await raise(A, held)).toBe('active-again');

      expect(await withTenantContext(A, () => batchModel.countDocuments({}).exec())).toBe(0);
      for (const id of [deleted, active, held]) expect(await markOf(A, id)).toBeUndefined();
    });

    it('a rejected deactivation is raised again only by a new deactivation after a reactivation', async () => {
      const first = new Date(clock);
      const ida = await seed(A, 'ida', { mark: first });
      await raise(A, ida);
      const [batch] = await withTenantContext(A, () => batchModel.find({}).lean().exec());
      await withTenantContext(A, () => batches.reject(String(batch._id), 'admin@corp.example'));

      // The same deactivation once more (its marker written back): nothing new
      await setMark(A, ida, first);
      expect(await raise(A, ida)).toBe('known');
      // Reactivated, then deactivated again: a new deactivation
      clock += 60 * 60 * 1000;
      await setMark(A, ida, new Date(clock));
      expect(await raise(A, ida)).toBe('raised');

      expect(await withTenantContext(A, () => batchModel.countDocuments({}).exec())).toBe(2);
      expect((await storedEvents(A)).map((e) => e.status).sort()).toEqual([
        'pending-approval',
        'rejected',
      ]);
    });

    it('settling one deactivation leaves the marker of a newer one', async () => {
      const older = new Date(clock);
      const newer = new Date(clock + 60_000);
      const ida = await seed(A, 'ida', { mark: older });
      // The identity provider deactivates the person again while the older one is being raised:
      // the newer marker lands right before the older one is cleared
      const original = identityModel.updateOne.bind(identityModel);
      const spy = jest.spyOn(identityModel, 'updateOne').mockImplementationOnce(((
        filter: Record<string, unknown>,
        update: Record<string, unknown>,
      ) => ({
        exec: async () => {
          await original(
            { _id: ida },
            { $set: { 'metadata.idpDeactivation': { at: newer, operation: 'delete' } } },
          ).exec();
          return original(filter, update).exec();
        },
      })) as never);

      try {
        expect(await raise(A, ida)).toBe('raised');
      } finally {
        spy.mockRestore();
      }

      expect(await markOf(A, ida)).toEqual({ at: newer, operation: 'delete' });
      // Its own signal finds the pending event of the older one, which covers it
      expect(await raise(A, ida)).toBe('in-offboarding');
      expect(await markOf(A, ida)).toBeUndefined();
      expect(await storedEvents(A)).toHaveLength(1);
    });

    it("another tenant's identity with the same id is not touched", async () => {
      const ida = await seed(A, 'ida', { mark: new Date(clock) });

      // Tenant B names tenant A's identity id
      expect(await raise(B, ida)).toBe('nothing-owed');

      expect(await withTenantContext(A, () => batchModel.countDocuments({}).exec())).toBe(0);
      expect(await withTenantContext(B, () => batchModel.countDocuments({}).exec())).toBe(0);
      expect(await storedEvents(B)).toEqual([]);
      expect(await markOf(A, ida)).toEqual(expect.objectContaining({ operation: 'patch' }));
    });
  });

  describe('the handler', () => {
    const deactivated = (identityId: string, tenantId: string) => ({
      eventId: 'e1',
      type: DomainEventType.IDENTITY_IDP_DEACTIVATED,
      aggregateId: identityId,
      timestamp: new Date().toISOString(),
      payload: {
        identityId,
        operation: 'patch' as const,
        deactivatedAt: new Date(clock).toISOString(),
      },
      metadata: {
        correlationId: 'c',
        depth: 0,
        emittedBy: 'test',
        actor: 'scim-inbound',
        tenantId,
      },
    });

    it("runs in the event's tenant", async () => {
      const ida = await seed(A, 'ida', { mark: new Date(clock) });

      expect(await handler.handleIdpDeactivated(deactivated(ida, A))).toBe('raised');
      expect(await storedEvents(A)).toHaveLength(1);
    });

    it('skips an event without a tenant', async () => {
      const ida = await seed(A, 'ida', { mark: new Date(clock) });

      expect(await handler.handleIdpDeactivated(deactivated(ida, ''))).toBeUndefined();
      expect(await storedEvents(A)).toEqual([]);
      expect(await markOf(A, ida)).toBeDefined();
    });
  });

  describe('the sweep', () => {
    it('raises a deactivation whose report was lost, exactly once', async () => {
      const ida = await seed(A, 'ida', { mark: new Date(clock) });
      await seedActive(A, 2);

      expect(await sweep.sweep()).toEqual({ raised: 1, started: 0 });
      expect(await sweep.sweep()).toEqual({ raised: 0, started: 0 });

      expect(await storedEvents(A)).toEqual([
        expect.objectContaining({ identityId: ida, status: 'pending-approval' }),
      ]);
    });

    it('a start that failed is retried by the sweep, with no HR sync', async () => {
      const ida = await seed(A, 'ida');
      const { batchId, eventId } = await seedIdpBatch(A, ida);
      events.emitAndWait.mockRejectedValueOnce(new Error('Temporal is down'));
      await withTenantContext(A, () => batches.approve(batchId, 'admin@corp.example'));
      await afterStarts(A, batchId);
      expect(await storedEvent(A, eventId)).toEqual(
        expect.objectContaining({ status: 'queued', startError: 'Temporal is down' }),
      );

      expect(await sweep.sweep()).toEqual({ raised: 0, started: 1 });
      expect(await sweep.sweep()).toEqual({ raised: 0, started: 0 });

      expect(await storedEvent(A, eventId)).toEqual(expect.objectContaining({ status: 'started' }));
      expect(offboardRequests()).toEqual([
        [ida, 'leaver:idp-deactivated'],
        [ida, 'leaver:idp-deactivated'],
      ]);
    });

    it('the sweep leaves a suspended tenant alone', async () => {
      const ida = await seed(A, 'ida', { mark: new Date(clock) });
      const idb = await seed(B, 'idb', { mark: new Date(clock) });
      tenantStatus.isActive.mockImplementation(async (tenantId: string) => tenantId !== A);

      expect(await sweep.sweep()).toEqual({ raised: 1, started: 0 });

      expect(await storedEvents(A)).toEqual([]);
      expect(await markOf(A, ida)).toBeDefined();
      expect(await storedEvents(B)).toEqual([expect.objectContaining({ identityId: idb })]);
    });

    it("the sweep leaves queued HR leaver events to their source's sync", async () => {
      const terry = await seed(A, 'terry', { hr: { hrStatus: 'terminated' } });
      await withTenantContext(A, () =>
        eventModel.create({
          tenantId: A,
          identityId: terry,
          sourceName: SOURCE,
          reason: 'terminated',
          eventKey: 'csv-hr:terminated:terminated|',
          status: 'queued',
          open: true,
          startError: 'Temporal is down',
          detectedAt: new Date(clock),
        }),
      );

      expect(await sweep.sweep()).toEqual({ raised: 0, started: 0 });
      expect(offboardRequests()).toEqual([]);
    });

    it('an identity that fails does not stop the others', async () => {
      const first = await seed(A, 'first', { mark: new Date(clock) });
      const second = await seed(A, 'second', { mark: new Date(clock) });
      const raiseOne = signal.raise.bind(signal);
      const spy = jest
        .spyOn(signal, 'raise')
        .mockImplementation(async (tenantId: string, identityId: string) => {
          if (identityId === first) throw new Error('read failed');
          return raiseOne(tenantId, identityId);
        });

      try {
        expect(await sweep.sweep()).toEqual({ raised: 1, started: 0 });
      } finally {
        spy.mockRestore();
      }
      expect(await storedEvents(A)).toEqual([expect.objectContaining({ identityId: second })]);
      expect(await markOf(A, first)).toBeDefined();
    });
  });
});
