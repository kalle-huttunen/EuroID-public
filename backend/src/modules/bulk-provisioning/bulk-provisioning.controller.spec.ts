/**
 * The bulk batch runs in the caller's tenant: the workflow input (and every user in it) takes
 * the request-context tenant, whatever tenantId the body carries.
 */

import { ConflictException, ForbiddenException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { withTenantContext } from '@infrastructure/multi-tenancy/tenant-context.helper';
import { BulkOperationType, OperationPriority } from '@shared/dtos/bulk-operation.dto';
import { UserStatus } from '@shared/dtos/standard-user.dto';
import { BulkProvisioningController } from './bulk-provisioning.controller';
import { DevToolsGuard } from '../dev-tools/dev-tools.guard';
import { BulkProvisioningService } from './bulk-provisioning.service';
import { AuditService } from '../audit/audit.service';
import { CorrelationConfigUnavailableError } from '../correlation-config/correlation-config.errors';
import { AdminTierTargetsService } from '../identity/admin-tier-targets.service';
import { IdentityService } from '../identity/identity.service';

describe('BulkProvisioningController tenant scoping', () => {
  let controller: BulkProvisioningController;
  const service = {
    startBulkProvisioning: jest.fn().mockResolvedValue('wf-1'),
    cancelWorkflow: jest.fn().mockResolvedValue(undefined),
    listActiveWorkflows: jest.fn().mockResolvedValue([]),
  };
  const adminTier = { assertMayWriteUsers: jest.fn() };
  const identityService = { isHrSource: jest.fn() };

  beforeEach(async () => {
    jest.clearAllMocks();
    identityService.isHrSource.mockResolvedValue(false);
    const moduleRef = await Test.createTestingModule({
      controllers: [BulkProvisioningController],
      providers: [
        { provide: BulkProvisioningService, useValue: service },
        { provide: AuditService, useValue: { logFireAndForget: jest.fn() } },
        // Lets every user through unless a test refuses
        { provide: AdminTierTargetsService, useValue: adminTier },
        { provide: IdentityService, useValue: identityService },
      ],
    }).compile();
    controller = moduleRef.get(BulkProvisioningController);
    adminTier.assertMayWriteUsers.mockResolvedValue(undefined);
  });

  it('ignores the tenantId of the body and of each user', async () => {
    const body = {
      batchId: 'batch-1',
      tenantId: 'tenant-b',
      initiatedBy: 'spoofed@corp.example',
      operations: [
        {
          id: 'op-1',
          type: BulkOperationType.CREATE,
          user: {
            sourceSystem: 'csv',
            sourceUserId: 'u1',
            tenantId: 'tenant-b',
            firstName: 'Ada',
            lastName: 'Lovelace',
            email: 'ada@corp.example',
            status: UserStatus.ACTIVE,
          },
          targetSystems: ['entra-id'],
          priority: OperationPriority.NORMAL,
        },
      ],
    };

    await withTenantContext('tenant-a', () =>
      controller.startBulkProvisioning(body, {
        sub: 'op',
        email: 'op@corp.example',
        name: 'Op',
        roles: ['operator'],
        tenantId: 'tenant-a',
      }),
    );

    const [request] = service.startBulkProvisioning.mock.calls[0];
    expect(request.tenantId).toBe('tenant-a');
    expect(request.operations[0].user.tenantId).toBe('tenant-a');
    expect(request.initiatedBy).toBe('op@corp.example');
  });

  // Hunt 2026-11-25 02 F10: an API caller who left requireApprovalForDeletes out deleted with no
  // approval (the UI sends true), and a principal without an email was recorded as 'admin', so
  // the segregation of duties check could not tell it from its approver
  it('requires delete approval unless the body turns it off, and records a principal without email by its id', async () => {
    const body = {
      batchId: 'batch-3',
      initiatedBy: 'x',
      operations: [
        {
          id: 'op-1',
          type: BulkOperationType.DELETE,
          user: {
            sourceSystem: 'csv',
            sourceUserId: 'u1',
            firstName: 'Ada',
            lastName: 'Lovelace',
            email: 'ada@corp.example',
            status: UserStatus.ACTIVE,
          },
          targetSystems: ['entra-id'],
          priority: OperationPriority.NORMAL,
        },
      ],
    };

    await withTenantContext('tenant-a', () =>
      controller.startBulkProvisioning(body, {
        sub: 'svc-hr-sync',
        name: 'HR sync client',
        roles: ['operator'],
        tenantId: 'tenant-a',
      } as never),
    );
    await withTenantContext('tenant-a', () =>
      controller.startBulkProvisioning({ ...body, requireApprovalForDeletes: false }),
    );

    const [[first], [second]] = service.startBulkProvisioning.mock.calls;
    expect(first.requireApprovalForDeletes).toBe(true);
    expect(first.initiatedBy).toBe('svc-hr-sync');
    expect(second.requireApprovalForDeletes).toBe(false);
  });

  // The national IDs could not be removed from the users (BulkProvisioningService): 503, try again
  it('answers 503 when the correlation settings cannot be read, not 500', async () => {
    service.startBulkProvisioning.mockRejectedValueOnce(new CorrelationConfigUnavailableError());
    const body = {
      batchId: 'batch-2',
      initiatedBy: 'op@corp.example',
      operations: [
        {
          id: 'op-1',
          type: BulkOperationType.CREATE,
          user: {
            sourceSystem: 'csv',
            sourceUserId: 'u1',
            firstName: 'Ada',
            lastName: 'Lovelace',
            email: 'ada@corp.example',
            status: UserStatus.ACTIVE,
          },
          targetSystems: ['entra-id'],
          priority: OperationPriority.NORMAL,
        },
      ],
    };

    await expect(
      withTenantContext('tenant-a', () => controller.startBulkProvisioning(body)),
    ).rejects.toMatchObject({ status: 503 });
  });

  // Review finding 2, 2026-12-01: a bulk user that names the source euroid-pam or the admin
  // account type would be an admin identity no privileged access route created: 400, nothing starts
  it.each([
    ['the source euroid-pam', { sourceSystem: 'euroid-pam' }],
    ['the admin account type', { employmentType: 'ADMIN_ACCOUNT' }],
  ])('refuses a user that names %s, naming the operation', async (_label, overrides) => {
    const user = {
      sourceSystem: 'csv',
      sourceUserId: 'u1',
      firstName: 'Ada',
      lastName: 'Lovelace',
      email: 'ada@corp.example',
      status: UserStatus.ACTIVE,
    };
    const op = (id: string, extra: object = {}) => ({
      id,
      type: BulkOperationType.UPDATE,
      user: { ...user, ...extra },
      targetSystems: ['entra-id'],
      priority: OperationPriority.NORMAL,
    });
    const body = {
      batchId: 'batch-4',
      initiatedBy: 'op@corp.example',
      operations: [op('op-1'), op('op-2', overrides)],
    };

    const err = await Promise.resolve(
      withTenantContext('tenant-a', () => controller.startBulkProvisioning(body)),
    ).catch((e: unknown) => e);

    expect(err).toMatchObject({ status: 400 });
    expect((err as Error).message).toMatch(/operation 2 \(op-2\)/);
    expect((err as Error).message).toMatch(/created through privileged access/);
    expect(service.startBulkProvisioning).not.toHaveBeenCalled();
  });

  // Review finding 3, 2026-12-01: every operation writes its user to the Hub and its target
  // accounts, so each user is resolved before the batch starts; a linked admin identity whose
  // tier the caller may not create is a 403 naming the operations, and nothing starts
  it('resolves every user before it starts, and starts nothing on a refusal', async () => {
    const user = {
      sourceSystem: 'csv',
      sourceUserId: 'u1',
      firstName: 'Ada',
      lastName: 'Lovelace',
      email: 'ada@corp.example',
      status: UserStatus.ACTIVE,
    };
    const op = (id: string, type: BulkOperationType) => ({
      id,
      type,
      user,
      targetSystems: ['entra-id'],
      priority: OperationPriority.NORMAL,
    });
    const body = {
      batchId: 'batch-5',
      initiatedBy: 'op@corp.example',
      operations: [op('op-1', BulkOperationType.UPDATE), op('op-2', BulkOperationType.DELETE)],
    };
    const operator = {
      sub: 'op',
      email: 'op@corp.example',
      name: 'Op',
      roles: ['operator'],
      tenantId: 'tenant-a',
    };
    const refusal = new ForbiddenException('Not started: operation 2 (op-2) would change ...');
    adminTier.assertMayWriteUsers.mockRejectedValueOnce(refusal);

    const err = await Promise.resolve(
      withTenantContext('tenant-a', () => controller.startBulkProvisioning(body, operator)),
    ).catch((e: unknown) => e);

    expect(err).toBe(refusal);
    expect(adminTier.assertMayWriteUsers).toHaveBeenCalledWith(
      [
        { entry: 'operation 1 (op-1)', user: { ...user, tenantId: 'tenant-a' } },
        { entry: 'operation 2 (op-2)', user: { ...user, tenantId: 'tenant-a' } },
      ],
      operator,
      'POST /bulk-provisioning/start',
    );
    expect(service.startBulkProvisioning).not.toHaveBeenCalled();
  });

  it('answers 409 when the batch to cancel is not running, not 500', async () => {
    service.cancelWorkflow.mockRejectedValueOnce(
      new ConflictException('The batch is not running (COMPLETED): there is nothing to cancel.'),
    );

    await expect(controller.cancelWorkflow('wf-1')).rejects.toMatchObject({ status: 409 });
  });

  it('refuses an operation naming an HR source of the tenant with 400 (P4-02)', async () => {
    identityService.isHrSource.mockImplementation(async (s: string) => s === 'workday-hr');
    const body = {
      batchId: 'batch-hr',
      initiatedBy: 'op@corp.example',
      operations: [
        {
          id: 'op-1',
          type: BulkOperationType.CREATE,
          user: {
            sourceSystem: 'workday-hr',
            sourceUserId: 'u1',
            firstName: 'Ada',
            lastName: 'Lovelace',
            email: 'ada@corp.example',
            status: UserStatus.ACTIVE,
          },
          targetSystems: ['entra-id'],
          priority: OperationPriority.NORMAL,
        },
      ],
    };

    const err = await Promise.resolve(
      withTenantContext('tenant-a', () => controller.startBulkProvisioning(body)),
    ).catch((e: unknown) => e);

    expect(err).toMatchObject({ status: 400 });
    expect((err as Error).message).toMatch(/operation 1 \(op-1\).*workday-hr.*HR source/);
    expect(adminTier.assertMayWriteUsers).not.toHaveBeenCalled();
    expect(service.startBulkProvisioning).not.toHaveBeenCalled();
  });

  it('protects POST /bulk-provisioning/test/sample-batch with DevToolsGuard (P4-25)', () => {
    const guards = Reflect.getMetadata(
      '__guards__',
      BulkProvisioningController.prototype.createSampleBatch,
    ) as unknown[] | undefined;
    expect(guards).toContain(DevToolsGuard);
  });

  it('lists active workflows via GET /bulk-provisioning/active for operators (P4-07)', async () => {
    const active = [
      {
        workflowId: 't-tenant-a-bulk-b1-1',
        triggeredBy: 'alice@corp.example',
        awaitingApproval: true,
        currentPhase: 'AWAITING_DELETE_APPROVAL',
      },
    ];
    service.listActiveWorkflows.mockResolvedValueOnce(active);

    const result = await controller.listActive();

    expect(result).toEqual({ success: true, workflows: active });
  });
});
