/**
 * BaselineVerificationService: starting the tenant's one check of backfilled baselines, deciding
 * an identity's findings (claim, then start the removal, then mover.started and the audit entry),
 * the take-over of a decision whose removal no longer runs, and the overview's running flag.
 */
import { ConflictException, NotFoundException } from '@nestjs/common';
import {
  WorkflowExecutionAlreadyStartedError,
  WorkflowIdConflictPolicy,
  WorkflowNotFoundError,
} from '@temporalio/common';
import { withTenantContext } from '@infrastructure/multi-tenancy/tenant-context.helper';
import { DomainEventType } from '@infrastructure/events/event-types';
import { DEFAULT_PROVISIONING_QUEUE } from '@infrastructure/temporal/task-queue.config';
import { BASELINE_VERIFICATION_PAGE_SIZE } from '@infrastructure/config/defaults';
import type { TemporalClientProvider } from '@infrastructure/temporal/temporal-client.provider';
import type { DomainEventEmitterService } from '@infrastructure/events/event-emitter.service';
import type { AuditService } from '../audit/audit.service';
import type { IdentityService } from '../identity/identity.service';
import type { BaselineVerificationStore } from './baseline-verification.store';
import { BaselineVerificationService } from './baseline-verification.service';

const TENANT = 'tenant-a';
const ID = '64b000000000000000000001';
const ADMIN = 'admin@acme.test';
const PASS_ID = `t-${TENANT}-baseline-verification`;
const REMOVAL_ID = `t-${TENANT}-baseline-removal-${ID}`;
const SALES = { system: 'entra', type: 'group', nativeId: 'g-sales' };
const FINANCE = { system: 'entra', type: 'group', nativeId: 'g-finance' };
/** When the list the admin decided on was checked. */
const SEEN = new Date('2026-12-01T09:00:00.123Z');

const description = (status: string, tenant = TENANT) => ({
  status: { name: status },
  searchAttributes: { TenantId: [tenant] },
});

function setup() {
  const order: string[] = [];
  const store = {
    overview: jest.fn(async () => ({ unverified: 3, counts: {}, items: [], total: 0 })),
    listBackfilled: jest.fn(async () => [ID]),
    claimDecision: jest.fn(async (..._args: unknown[]) => {
      order.push('claim');
      return { remove: [SALES], keep: [FINANCE] };
    }),
    openDecision: jest.fn(async () => null as { at: Date } | null),
    releaseDecision: jest.fn(async () => {
      order.push('release');
    }),
  };
  const identityService = {
    findIdentityById: jest.fn(
      async (): Promise<unknown> => ({
        _id: ID,
        accessBaseline: { attributes: {}, backfilledAt: new Date('2026-11-29T00:00:00Z') },
      }),
    ),
  };
  const audit = { log: jest.fn(async () => ({})) };
  const eventEmitter = { emit: jest.fn() };
  const describe = jest.fn(async (): Promise<unknown> => {
    throw new WorkflowNotFoundError('not found', 'x', undefined);
  });
  const start = jest.fn(async (_wf: unknown, options: { workflowId: string }) => {
    order.push(`start ${options.workflowId}`);
    return { workflowId: options.workflowId };
  });
  const client = { workflow: { start, getHandle: jest.fn(() => ({ describe })) } };
  const temporal = { getClient: () => client };
  const service = new BaselineVerificationService(
    store as unknown as BaselineVerificationStore,
    identityService as unknown as IdentityService,
    audit as unknown as AuditService,
    temporal as unknown as TemporalClientProvider,
    eventEmitter as unknown as DomainEventEmitterService,
  );
  return { service, store, identityService, audit, eventEmitter, start, describe, order };
}

const inTenant = <T>(fn: () => Promise<T>) => withTenantContext(TENANT, fn);

describe('BaselineVerificationService', () => {
  describe('start', () => {
    it('starts one check for the tenant with the page size and audits ACCESS_BASELINE_CHECK_STARTED with the admin as actor', async () => {
      const { service, start, audit } = setup();

      await expect(inTenant(() => service.start(ADMIN))).resolves.toEqual({ workflowId: PASS_ID });

      expect(start).toHaveBeenCalledTimes(1);
      expect(start.mock.calls[0][1]).toEqual(
        expect.objectContaining({
          taskQueue: DEFAULT_PROVISIONING_QUEUE,
          workflowId: PASS_ID,
          workflowIdConflictPolicy: WorkflowIdConflictPolicy.FAIL,
          args: [{ tenantId: TENANT, pageSize: BASELINE_VERIFICATION_PAGE_SIZE }],
          searchAttributes: { TenantId: [TENANT] },
          memo: expect.objectContaining({ triggeredBy: ADMIN }),
        }),
      );
      expect(audit.log).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'ACCESS_BASELINE_CHECK_STARTED',
          actor: ADMIN,
          resourceId: PASS_ID,
          tenantId: TENANT,
        }),
      );
    });

    it('answers 409 while a check runs and 409 when no baseline awaits verification', async () => {
      const running = setup();
      running.start.mockRejectedValue(
        new WorkflowExecutionAlreadyStartedError(
          'running',
          PASS_ID,
          'baselineVerificationWorkflow',
        ),
      );
      await expect(inTenant(() => running.service.start(ADMIN))).rejects.toBeInstanceOf(
        ConflictException,
      );
      expect(running.audit.log).not.toHaveBeenCalled();

      const none = setup();
      none.store.listBackfilled.mockResolvedValue([]);
      await expect(inTenant(() => none.service.start(ADMIN))).rejects.toThrow(
        'No access baseline awaits verification.',
      );
      expect(none.start).not.toHaveBeenCalled();
      expect(none.audit.log).not.toHaveBeenCalled();
    });
  });

  describe('decide', () => {
    it("decide claims the record, then starts the removal workflow under the identity's id with the removals, the kept findings and the admin", async () => {
      const { service, store, start, order } = setup();

      await expect(
        inTenant(() =>
          service.decide(
            ID,
            { remove: [SALES], checkedAt: SEEN, comment: 'left over from Sales' },
            ADMIN,
          ),
        ),
      ).resolves.toEqual({ workflowId: REMOVAL_ID });

      expect(order).toEqual(['claim', `start ${REMOVAL_ID}`]);
      expect(store.claimDecision).toHaveBeenCalledWith(TENANT, ID, {
        by: ADMIN,
        at: expect.any(Date),
        comment: 'left over from Sales',
        remove: [SALES],
        checkedAt: SEEN,
      });
      expect(start.mock.calls[0][1]).toEqual(
        expect.objectContaining({
          workflowId: REMOVAL_ID,
          workflowIdConflictPolicy: WorkflowIdConflictPolicy.FAIL,
          args: [
            {
              identityId: ID,
              tenantId: TENANT,
              remove: [SALES],
              keep: [FINANCE],
              decidedBy: ADMIN,
            },
          ],
          searchAttributes: { TenantId: [TENANT] },
        }),
      );
    });

    it('decide emits mover.started and audits ACCESS_BASELINE_DECIDED with the removed and kept entitlements', async () => {
      const { service, eventEmitter, audit } = setup();

      await inTenant(() =>
        service.decide(ID, { remove: [SALES], checkedAt: SEEN, comment: 'left over' }, ADMIN),
      );

      expect(eventEmitter.emit).toHaveBeenCalledWith(
        DomainEventType.MOVER_STARTED,
        ID,
        {
          identityId: ID,
          workflowId: REMOVAL_ID,
          trigger: 'baseline-verification',
          changedFields: [],
        },
        { tenantId: TENANT, actor: ADMIN },
      );
      expect(audit.log).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'ACCESS_BASELINE_DECIDED',
          actor: ADMIN,
          resourceType: 'identity',
          resourceId: ID,
          tenantId: TENANT,
          payload: {
            metadata: {
              workflowId: REMOVAL_ID,
              removed: [SALES],
              kept: [FINANCE],
              comment: 'left over',
            },
          },
        }),
      );
    });

    it('answers 404 for an identity without a backfilled baseline', async () => {
      const { service, store, identityService } = setup();
      identityService.findIdentityById.mockResolvedValue({
        _id: ID,
        accessBaseline: { attributes: {} },
      });

      await expect(
        inTenant(() => service.decide(ID, { remove: [], checkedAt: SEEN }, ADMIN)),
      ).rejects.toBeInstanceOf(NotFoundException);
      expect(store.claimDecision).not.toHaveBeenCalled();
    });

    it('decide answers 409 while a removal for the identity runs and writes nothing', async () => {
      const { service, store, start, describe, audit, eventEmitter } = setup();
      store.claimDecision.mockRejectedValue(new ConflictException('being applied'));
      store.openDecision.mockResolvedValue({ at: new Date('2026-12-01T10:00:00Z') });
      describe.mockResolvedValue(description('RUNNING'));

      await expect(
        inTenant(() => service.decide(ID, { remove: [SALES], checkedAt: SEEN }, ADMIN)),
      ).rejects.toThrow('A decision for this identity is being applied.');

      expect(store.claimDecision).toHaveBeenCalledTimes(1);
      expect(store.releaseDecision).not.toHaveBeenCalled();
      expect(start).not.toHaveBeenCalled();
      expect(audit.log).not.toHaveBeenCalled();
      expect(eventEmitter.emit).not.toHaveBeenCalled();
    });

    it('decide on a list a later check replaced answers 409 to review again and starts nothing', async () => {
      const { service, store, start, audit } = setup();
      const changed =
        'The findings of this identity changed since they were listed. Review them again.';
      store.claimDecision.mockRejectedValue(new ConflictException(changed));

      await expect(
        inTenant(() => service.decide(ID, { remove: [SALES], checkedAt: SEEN }, ADMIN)),
      ).rejects.toThrow(changed);

      expect(store.claimDecision).toHaveBeenCalledWith(
        TENANT,
        ID,
        expect.objectContaining({ checkedAt: SEEN }),
      );
      expect(start).not.toHaveBeenCalled();
      expect(audit.log).not.toHaveBeenCalled();
    });

    it('decide takes over a record whose removal no longer runs', async () => {
      const { service, store, start, describe } = setup();
      const stale = new Date('2026-12-01T10:00:00Z');
      store.claimDecision
        .mockRejectedValueOnce(new ConflictException('being applied'))
        .mockResolvedValueOnce({ remove: [SALES], keep: [] });
      store.openDecision.mockResolvedValue({ at: stale });
      describe.mockResolvedValue(description('TERMINATED'));

      await inTenant(() => service.decide(ID, { remove: [SALES], checkedAt: SEEN }, ADMIN));

      expect(store.claimDecision).toHaveBeenCalledTimes(2);
      expect(store.claimDecision.mock.calls[1][3]).toBe(stale);
      expect(start).toHaveBeenCalledTimes(1);
    });

    it('a failed workflow start releases the claim and lets the failure through', async () => {
      const { service, store, start, audit, order } = setup();
      start.mockRejectedValue(new Error('Temporal unavailable'));

      await expect(
        inTenant(() => service.decide(ID, { remove: [SALES], checkedAt: SEEN }, ADMIN)),
      ).rejects.toThrow('Temporal unavailable');

      const at = (store.claimDecision.mock.calls[0][2] as { at: Date }).at;
      expect(store.releaseDecision).toHaveBeenCalledWith(TENANT, ID, at);
      expect(order).toEqual(['claim', 'release']);
      expect(audit.log).not.toHaveBeenCalled();
    });
  });

  describe('overview', () => {
    it('answers running from the pass workflow of the tenant', async () => {
      const { service, describe } = setup();
      describe.mockResolvedValue(description('RUNNING'));
      await expect(inTenant(() => service.overview({ page: 1, limit: 50 }))).resolves.toEqual(
        expect.objectContaining({ unverified: 3, running: true }),
      );

      describe.mockRejectedValue(new WorkflowNotFoundError('gone', PASS_ID, undefined));
      await expect(inTenant(() => service.overview({ page: 1, limit: 50 }))).resolves.toEqual(
        expect.objectContaining({ running: false }),
      );
    });

    it('the overview answers running: null when Temporal cannot be asked', async () => {
      const { service, store, describe } = setup();
      describe.mockRejectedValue(new Error('connection refused'));

      await expect(inTenant(() => service.overview({ page: 1, limit: 50 }))).resolves.toEqual({
        unverified: 3,
        counts: {},
        items: [],
        total: 0,
        running: null,
      });
      expect(store.overview).toHaveBeenCalledWith(TENANT, { page: 1, limit: 50 });
    });
  });
});
