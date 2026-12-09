import { Test } from '@nestjs/testing';
import { WorkflowExecutionAlreadyStartedError, WorkflowNotFoundError } from '@temporalio/common';
import { createMockLoggerFactory } from '@testing/test-helpers';
import { MoverService, type MoverStartInput } from './mover.service';
import { AuditService } from '../audit/audit.service';
import { LoggerFactoryService } from '@infrastructure/observability/contextual-logger.service';
import { TemporalClientProvider } from '@infrastructure/temporal/temporal-client.provider';
import { DomainEventEmitterService } from '@infrastructure/events/event-emitter.service';
import { DomainEventType } from '@infrastructure/events/event-types';

jest.mock('@infrastructure/middleware/get-request-context', () => ({
  getRequestContext: jest.fn().mockReturnValue({ tenantId: 'test-tenant' }),
}));

import { getRequestContext } from '@infrastructure/middleware/get-request-context';
const mockGetRequestContext = getRequestContext as jest.Mock;

describe('MoverService', () => {
  let service: MoverService;
  let mockAuditService: { logFireAndForget: jest.Mock };
  let emit: jest.Mock;
  let mockLogger: ReturnType<typeof createMockLoggerFactory>['logger'];
  let mockWorkflowStart: jest.Mock;
  let mockTemporalClientProvider: {
    getClient: jest.Mock;
  };

  const baseMoverInput: MoverStartInput = {
    identityId: 'id-001',
    tenantId: 'test-tenant',
    changedFields: ['department', 'title'],
    previousAttributes: { department: 'Sales', title: 'Rep' },
  };

  beforeEach(async () => {
    mockWorkflowStart = jest.fn().mockResolvedValue({ workflowId: 'mock-workflow-id' });
    mockTemporalClientProvider = {
      getClient: jest.fn().mockReturnValue({ workflow: { start: mockWorkflowStart } }),
    };
    mockAuditService = { logFireAndForget: jest.fn() };
    emit = jest.fn();
    mockGetRequestContext.mockReturnValue({ tenantId: 'test-tenant' });
    const { factory: loggerFactory, logger } = createMockLoggerFactory();
    mockLogger = logger;

    const module = await Test.createTestingModule({
      providers: [
        MoverService,
        { provide: AuditService, useValue: mockAuditService },
        { provide: LoggerFactoryService, useValue: loggerFactory },
        { provide: TemporalClientProvider, useValue: mockTemporalClientProvider },
        { provide: DomainEventEmitterService, useValue: { emit } },
      ],
    }).compile();

    service = module.get<MoverService>(MoverService);
  });

  describe('triggerMover', () => {
    it('names the workflow by tenant and identity id, never by email', async () => {
      const workflowId = await service.triggerMover(baseMoverInput);

      expect(workflowId).toBe('t-test-tenant-mover-id-001');
    });

    it('starts the workflow with ids and policy attributes only: no email, names or contact data', async () => {
      // A PATCH that changed the department together with names and contact data
      const withPersonalData = {
        ...baseMoverInput,
        email: 'jane@example.com',
        previousAttributes: {
          department: 'Sales',
          title: 'Rep',
          displayName: 'Jane Doe',
          email: 'jane@example.com',
          mobilePhone: '+358 40 123 4567',
        },
      } as MoverStartInput;

      await service.triggerMover(withPersonalData);

      const options = mockWorkflowStart.mock.calls[0][1];
      expect(options.args).toEqual([
        {
          identityId: 'id-001',
          tenantId: 'test-tenant',
          changedFields: ['department', 'title'],
          previousAttributes: { department: 'Sales', title: 'Rep' },
          trigger: 'attribute-change',
        },
      ]);
      expect(options.memo).toEqual(
        expect.objectContaining({ changedFields: ['department', 'title'] }),
      );
      const started = JSON.stringify(options);
      for (const personal of ['jane', 'Jane', '4567']) expect(started).not.toContain(personal);
    });

    it('should call auditService.logFireAndForget with correct data', async () => {
      await service.triggerMover(baseMoverInput);

      expect(mockAuditService.logFireAndForget).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'MOVER_WORKFLOW_STARTED',
          severity: 'info',
          actor: 'MoverService',
          resourceType: 'workflow',
          resourceId: 't-test-tenant-mover-id-001',
          resourceName: 'Mover: identity id-001',
          description:
            'Mover workflow started for identity id-001 (attribute-change): department, title',
          tenantId: 'test-tenant',
        }),
      );
    });

    it('publishes mover.started for the timeline, without the email', async () => {
      await service.triggerMover(baseMoverInput);

      expect(emit).toHaveBeenCalledWith(
        DomainEventType.MOVER_STARTED,
        'id-001',
        {
          identityId: 'id-001',
          workflowId: 't-test-tenant-mover-id-001',
          trigger: 'attribute-change',
          changedFields: ['department', 'title'],
        },
        { tenantId: 'test-tenant', actor: 'MoverService' },
      );
    });

    it('a re-evaluation carries its trigger and the operator as actor', async () => {
      await service.triggerMover(
        { ...baseMoverInput, trigger: 're-evaluate' },
        { requestedBy: 'ops@acme.test' },
      );

      expect(mockWorkflowStart).toHaveBeenCalledWith(
        expect.any(Function),
        expect.objectContaining({
          args: [expect.objectContaining({ trigger: 're-evaluate' })],
          memo: expect.objectContaining({ triggeredBy: 'ops@acme.test', trigger: 're-evaluate' }),
        }),
      );
      expect(emit.mock.calls[0][3]).toEqual({ tenantId: 'test-tenant', actor: 'ops@acme.test' });
      expect(mockAuditService.logFireAndForget).toHaveBeenCalledWith(
        expect.objectContaining({ actor: 'ops@acme.test' }),
      );
    });

    it('passes a sync to Entra ID the edit asked for (PATCH ?syncToEntra=true) to the run', async () => {
      await service.triggerMover({ ...baseMoverInput, syncToEntra: true });

      expect(mockWorkflowStart.mock.calls[0][1].args).toEqual([
        {
          identityId: 'id-001',
          tenantId: 'test-tenant',
          changedFields: ['department', 'title'],
          previousAttributes: { department: 'Sales', title: 'Rep' },
          trigger: 'attribute-change',
          syncToEntra: true,
        },
      ]);
    });

    it('should use input.tenantId when provided', async () => {
      const inputWithTenant: MoverStartInput = {
        ...baseMoverInput,
        tenantId: 'explicit-tenant',
      };

      await service.triggerMover(inputWithTenant);

      expect(mockWorkflowStart).toHaveBeenCalledWith(
        expect.any(Function),
        expect.objectContaining({
          workflowId: 't-explicit-tenant-mover-id-001',
          args: [expect.objectContaining({ tenantId: 'explicit-tenant' })],
          searchAttributes: { TenantId: ['explicit-tenant'] },
        }),
      );
    });

    it('should fall back to request context tenantId', async () => {
      const inputNoTenant: MoverStartInput = {
        ...baseMoverInput,
        tenantId: '',
      };

      await service.triggerMover(inputNoTenant);

      expect(mockWorkflowStart).toHaveBeenCalledWith(
        expect.any(Function),
        expect.objectContaining({
          workflowId: 't-test-tenant-mover-id-001',
          args: [expect.objectContaining({ tenantId: 'test-tenant' })],
          searchAttributes: { TenantId: ['test-tenant'] },
        }),
      );
    });
  });

  // Hunt 2026-11-25 03 F5: an edit that met an open run was dropped
  describe('startOrQueueMover', () => {
    const signal = jest.fn();
    const query = jest.fn();
    let result: jest.Mock;
    const alreadyStarted = () =>
      new WorkflowExecutionAlreadyStartedError(
        'Workflow execution already started',
        't-test-tenant-mover-id-001',
        'moverWorkflow',
      );

    const auditActions = () =>
      mockAuditService.logFireAndForget.mock.calls.map(([entry]) => entry.action);

    const expectNotStartedAudit = () => {
      expect(auditActions()).not.toContain('MOVER_CHANGE_QUEUED');
      const notStarted = mockAuditService.logFireAndForget.mock.calls
        .map(([entry]) => entry)
        .filter((entry) => entry.action === 'MOVER_CHANGE_NOT_STARTED');
      expect(notStarted).toHaveLength(1);
      expect(notStarted[0]).toMatchObject({
        severity: 'error',
        actor: 'op@corp.example',
        resourceType: 'workflow',
        resourceId: 't-test-tenant-mover-id-001',
        tenantId: 'test-tenant',
      });
      expect(notStarted[0].description).toMatch(
        /^Mover change not started for identity id-001: department, title\b/,
      );
      expect(notStarted[0].description).toContain("re-evaluate the identity's access");
    };

    beforeEach(() => {
      signal.mockReset().mockResolvedValue(undefined);
      query.mockReset().mockResolvedValue(true);
      result = jest.fn().mockResolvedValue('done');
      mockTemporalClientProvider.getClient.mockReturnValue({
        workflow: {
          start: mockWorkflowStart,
          getHandle: jest.fn(() => ({
            signal,
            query,
            result,
            describe: async () => ({
              status: { name: 'RUNNING' },
              searchAttributes: { TenantId: ['test-tenant'] },
            }),
          })),
        },
      });
    });

    it('starts a run when none is open', async () => {
      await expect(service.startOrQueueMover(baseMoverInput)).resolves.toEqual({
        workflowId: 't-test-tenant-mover-id-001',
        queued: false,
      });
      expect(signal).not.toHaveBeenCalled();
    });

    it('queues the edit on the open run with only what the baseline keeps', async () => {
      mockWorkflowStart.mockRejectedValueOnce(alreadyStarted());

      const start = await service.startOrQueueMover(
        {
          ...baseMoverInput,
          previousAttributes: { department: 'Sales', mobilePhone: '+358 40 123 4567' },
          syncToEntra: true,
        },
        { requestedBy: 'op@corp.example' },
      );

      expect(start).toEqual({ workflowId: 't-test-tenant-mover-id-001', queued: true });
      expect(signal).toHaveBeenCalledWith(expect.objectContaining({ name: 'reevaluate' }), {
        changedFields: ['department', 'title'],
        previousAttributes: { department: 'Sales' },
        syncToEntra: true,
      });
      expect(mockAuditService.logFireAndForget).toHaveBeenCalledWith(
        expect.objectContaining({ action: 'MOVER_CHANGE_QUEUED', actor: 'op@corp.example' }),
      );
      expect(auditActions().filter((action) => action === 'MOVER_CHANGE_QUEUED')).toHaveLength(1);
    });

    it('starts a run of its own when the open one ended before the signal', async () => {
      mockWorkflowStart.mockRejectedValueOnce(alreadyStarted());
      signal.mockRejectedValueOnce(
        new WorkflowNotFoundError('closed', 't-test-tenant-mover-id-001', undefined),
      );

      await expect(service.startOrQueueMover(baseMoverInput)).resolves.toEqual({
        workflowId: 't-test-tenant-mover-id-001',
        queued: false,
      });
      expect(mockWorkflowStart).toHaveBeenCalledTimes(2);
    });

    // Every worker from fc1f4280 on continues a run with its signalled edit, so every open run is
    // signalled directly and nothing waits in the API.
    it('signals an open run without asking it first, and nothing waits on that run', async () => {
      mockWorkflowStart.mockRejectedValueOnce(alreadyStarted());

      const start = await service.startOrQueueMover(baseMoverInput);

      expect(query).not.toHaveBeenCalled();
      expect(signal).toHaveBeenCalledWith(expect.objectContaining({ name: 'reevaluate' }), {
        changedFields: ['department', 'title'],
        previousAttributes: { department: 'Sales', title: 'Rep' },
      });
      expect(start).toEqual({ workflowId: 't-test-tenant-mover-id-001', queued: true });
      await new Promise((resolve) => setImmediate(resolve));
      expect(result).not.toHaveBeenCalled();
      expect(mockWorkflowStart).toHaveBeenCalledTimes(1);
    });

    it('an edit that cannot be signalled is not answered as queued', async () => {
      mockWorkflowStart.mockRejectedValueOnce(alreadyStarted());
      signal.mockRejectedValueOnce(new Error('Temporal unavailable'));

      await expect(
        service.startOrQueueMover(baseMoverInput, { requestedBy: 'op@corp.example' }),
      ).rejects.toThrow('Temporal unavailable');

      expectNotStartedAudit();
      expect(
        mockAuditService.logFireAndForget.mock.calls.find(
          ([entry]) => entry.action === 'MOVER_CHANGE_NOT_STARTED',
        )![0].description,
      ).toContain('Temporal unavailable');
    });

    it('audits a start that fails for any other reason too, and lets the failure through', async () => {
      mockWorkflowStart.mockRejectedValueOnce(new Error('Temporal unavailable'));

      await expect(
        service.startOrQueueMover(baseMoverInput, { requestedBy: 'op@corp.example' }),
      ).rejects.toThrow('Temporal unavailable');

      expectNotStartedAudit();
    });

    // Review finding on 8604aabf: the reason went into the audit entry and the log at any length
    it('bounds the failure reason in the audit entry and the log', async () => {
      const huge = `Temporal unavailable: ${'x'.repeat(10_000)}`;
      mockWorkflowStart.mockRejectedValueOnce(new Error(huge));

      await expect(
        service.startOrQueueMover(baseMoverInput, { requestedBy: 'op@corp.example' }),
      ).rejects.toThrow('Temporal unavailable');

      expectNotStartedAudit();
      const description = mockAuditService.logFireAndForget.mock.calls.find(
        ([entry]) => entry.action === 'MOVER_CHANGE_NOT_STARTED',
      )![0].description as string;
      expect(description).toContain('(Temporal unavailable: xxx');
      expect(description).not.toContain('x'.repeat(301));
      expect(description.length).toBeLessThan(600);
      expect(description).toMatch(/The edit is saved and no run applies it: re-evaluate/);
      const logged = mockLogger.error.mock.calls.map(([message]) => String(message));
      expect(logged).toContain(description);
    });

    it('lets any other start failure through', async () => {
      mockWorkflowStart.mockRejectedValueOnce(new Error('Temporal unavailable'));

      await expect(service.startOrQueueMover(baseMoverInput)).rejects.toThrow(
        'Temporal unavailable',
      );
      expect(signal).not.toHaveBeenCalled();
    });
  });
});
