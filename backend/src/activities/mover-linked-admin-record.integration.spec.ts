/**
 * recordLinkedAdminOutcome against the real stores: in-memory MongoDB with the real
 * UserEventService and AuditService, their unique indexes built before the test. The timeline
 * keeps one entry per { tenantId, eventId, type }, so the person's entry and the admin
 * identity's copy of one result need two event ids, or the index drops the copy without an
 * error; a retried activity must write nothing twice. A mocked store cannot show either.
 */
import mongoose, { Model } from 'mongoose';
import { tenantPlugin } from '@infrastructure/multi-tenancy/tenant.plugin';
import { connectTestDb, clearTestDb, closeTestDb } from '@testing';
import type { MoverLinkedAdminResult } from '@shared/types/mover';
import { AuditService } from '../modules/audit/audit.service';
import {
  AuditEvent,
  AuditEventDocument,
  AuditEventSchema,
} from '../modules/audit/schemas/audit-event.schema';
import {
  AuditChainHead,
  AuditChainHeadDocument,
  AuditChainHeadSchema,
} from '../modules/audit/schemas/audit-chain-head.schema';
import { UserEventService } from '../modules/identity/user-event.service';
import {
  UserEvent,
  UserEventDocument,
  UserEventSchema,
} from '../modules/identity/schemas/user-event.schema';
import type { IdentityService } from '../modules/identity/identity.service';
import type { LinkedAdminChangeService } from '../modules/mover/linked-admin-change.service';
import { MoverLinkedAdminActivities } from './mover-linked-admin.activities';

mongoose.plugin(tenantPlugin);

const TENANT = 'tenant-a';
const RUN = { workflowId: 'mover-id-1', runId: 'run-1', trigger: 'attribute-change' as const };

describe('recordLinkedAdminOutcome with the real timeline and audit stores (MongoDB)', () => {
  let audits: Model<AuditEventDocument>;
  let timeline: Model<UserEventDocument>;
  let activities: MoverLinkedAdminActivities;

  beforeAll(async () => {
    await connectTestDb();
    audits = mongoose.model(
      AuditEvent.name,
      AuditEventSchema,
    ) as unknown as Model<AuditEventDocument>;
    timeline = mongoose.model(
      UserEvent.name,
      UserEventSchema,
    ) as unknown as Model<UserEventDocument>;
    const chainHeads = mongoose.model(
      AuditChainHead.name,
      AuditChainHeadSchema,
    ) as unknown as Model<AuditChainHeadDocument>;
    // The unique indexes are what drops a second row: built before the test runs
    await Promise.all([audits.init(), chainHeads.init(), timeline.init()]);
    activities = new MoverLinkedAdminActivities(
      {} as IdentityService,
      {} as LinkedAdminChangeService,
      new UserEventService(timeline),
      new AuditService(audits, chainHeads),
    );
  });

  afterEach(async () => {
    await clearTestDb();
  });

  afterAll(async () => {
    await closeTestDb();
  });

  it('writes each entry once: both timelines hold the removal, every event id of the run is distinct, and a second call adds no row', async () => {
    const results: MoverLinkedAdminResult[] = [
      {
        adminTier: 'TIER_1',
        adminIdentityId: 'admin-1',
        systems: [
          { system: 'entra', outcome: 'updated', added: [], removed: ['Finance Admins'] },
          {
            system: 'ad',
            outcome: 'failed',
            added: [],
            removed: ['CN=Payables Admins,OU=Groups,DC=acme,DC=test'],
            reason: 'ad: LDAP unavailable',
          },
        ],
        notGranted: [],
        unjustified: false,
      },
      {
        adminTier: 'TIER_0',
        systems: [],
        notGranted: [{ type: 'role', action: 'add', target: 'entra-id', targetId: 'role-ga' }],
        unjustified: false,
      },
    ];

    await activities.recordLinkedAdminOutcome('id-1', results, RUN, TENANT);

    const rows = await timeline.find({ tenantId: TENANT }).lean().exec();
    const removedFor = (userId: string) =>
      rows.filter((r) => r.userId === userId && r.title === 'Privileged access removed: entra');
    expect(removedFor('id-1')).toHaveLength(1);
    expect(removedFor('admin-1')).toHaveLength(1);
    // The removal and the failure on both timelines, the not-granted note on the person's
    expect(rows).toHaveLength(5);
    expect(new Set(rows.map((r) => r.eventId)).size).toBe(rows.length);
    const auditRows = await audits.find({ tenantId: TENANT }).lean().exec();
    expect(auditRows.map((a) => a.action).sort()).toEqual([
      'PRIVILEGED_ACCESS_NOT_GRANTED',
      'PRIVILEGED_ACCESS_NOT_REMOVED',
      'PRIVILEGED_ACCESS_REMOVED',
    ]);
    expect(new Set(auditRows.map((a) => a.eventId)).size).toBe(auditRows.length);

    // A retried activity: the same arguments write no row
    await activities.recordLinkedAdminOutcome('id-1', results, RUN, TENANT);

    expect(await timeline.countDocuments({ tenantId: TENANT }).exec()).toBe(rows.length);
    expect(await audits.countDocuments({ tenantId: TENANT }).exec()).toBe(auditRows.length);
  });
});
