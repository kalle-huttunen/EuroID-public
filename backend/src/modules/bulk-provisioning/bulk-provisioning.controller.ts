/**
 * Bulk Provisioning Controller
 *
 * REST API endpoints for bulk user provisioning operations.
 *
 * Endpoints:
 * - POST /bulk-provisioning/start - Start a bulk provisioning workflow
 * - GET /bulk-provisioning/status/:workflowId - Get workflow status and progress
 * - GET /bulk-provisioning/results/:workflowId - Get final results
 * - GET /bulk-provisioning/partial-results/:workflowId - Get partial results (while running)
 * - POST /bulk-provisioning/approve-deletes/:workflowId - Approve delete operations
 * - POST /bulk-provisioning/cancel/:workflowId - Cancel a running workflow
 */

import {
  Controller,
  Get,
  Post,
  Body,
  Param,
  HttpException,
  HttpStatus,
  Logger,
  ForbiddenException,
  NotFoundException,
  ConflictException,
  BadRequestException,
  UseGuards,
} from '@nestjs/common';
import { ApiTags, ApiOperation, ApiBearerAuth, ApiResponse } from '@nestjs/swagger';
import { Roles } from '@infrastructure/auth/roles.decorator';
import { AuthUser } from '@infrastructure/auth/auth-user.decorator';
import type { AuthUser as AuthUserType } from '@infrastructure/auth/auth-user.decorator';
import { BulkProvisioningService } from './bulk-provisioning.service';
import {
  BulkOperationRequest,
  BulkOperation,
  BulkOperationType,
  OperationPriority,
} from '@shared/dtos/bulk-operation.dto';
import { UserStatus } from '@shared/dtos/standard-user.dto';
import { temporalWorkflowUrl } from '@infrastructure/config/temporal.config';
import { AuditService } from '../audit/audit.service';
import { getRequestContext } from '@infrastructure/middleware/get-request-context';
import { getCurrentTenantId } from '@infrastructure/multi-tenancy/tenant-context.helper';
import { z, ZodError } from 'zod';
import { CorrelationConfigUnavailableError } from '../correlation-config/correlation-config.errors';
import {
  adminAccountFieldRefusal,
  hrSourceRefusalMessage,
} from '../identity/console-identity-writes';
import { AdminTierTargetsService } from '../identity/admin-tier-targets.service';
import { IdentityService } from '../identity/identity.service';
import { ApiAdminTierForbidden } from '../identity/admin-tier-change.interceptor';
import { DevToolsGuard } from '../dev-tools/dev-tools.guard';

// ── Zod input schema for @Body() validation ──

const BulkOperationSchema = z.object({
  id: z.string().min(1).max(200),
  type: z.nativeEnum(BulkOperationType),
  // No tenantId: the controller sets each user's tenant from the request context.
  user: z
    .object({
      sourceSystem: z.string().min(1),
      sourceUserId: z.string().min(1),
      firstName: z.string().min(1).max(200),
      lastName: z.string().min(1).max(200),
      email: z.string().email().max(320),
      status: z.nativeEnum(UserStatus),
    })
    .passthrough(),
  targetSystems: z.array(z.string().min(1).max(200)).min(1).max(50),
  priority: z.nativeEnum(OperationPriority),
  requiresApproval: z.boolean().optional(),
  metadata: z.record(z.string().max(100), z.unknown()).optional(),
});

// No tenantId: the batch always runs in the caller's tenant (request context).
const BulkOperationRequestSchema = z.object({
  batchId: z.string().min(1).max(200),
  operations: z.array(BulkOperationSchema).min(1).max(10000),
  dryRun: z.boolean().optional(),
  continueOnError: z.boolean().optional(),
  batchSize: z.number().int().positive().max(1000).optional(),
  // Deletes wait for an approval unless the caller turns it off, as the UI's default does
  requireApprovalForDeletes: z.boolean().default(true),
  initiatedBy: z.string().min(1).max(200),
  notes: z.string().max(2000).optional(),
});

@ApiTags('Bulk Provisioning')
@ApiBearerAuth('jwt')
@Controller('bulk-provisioning')
export class BulkProvisioningController {
  private readonly logger = new Logger(BulkProvisioningController.name);

  constructor(
    private readonly bulkProvisioningService: BulkProvisioningService,
    private readonly auditService: AuditService,
    private readonly adminTier: AdminTierTargetsService,
    private readonly identityService: IdentityService,
  ) {}

  /**
   * Start a bulk provisioning workflow
   *
   * @example
   * POST /bulk-provisioning/start
   * {
   *   "batchId": "batch-001",
   *   "operations": [
   *     {
   *       "id": "op-1",
   *       "type": "CREATE",
   *       "user": { ... },
   *       "targetSystems": ["entra-id", "active-directory"],
   *       "priority": "NORMAL"
   *     }
   *   ],
   *   "dryRun": false,
   *   "continueOnError": true,
   *   "batchSize": 10,
   *   "requireApprovalForDeletes": true,
   *   "initiatedBy": "admin@acme.com"
   * }
   */
  @Post('start')
  @Roles('operator')
  @ApiOperation({ summary: 'Start bulk provisioning workflow' })
  @ApiResponse({
    status: 400,
    description:
      'Validation failed, or an operation names sourceSystem euroid-pam or employmentType ' +
      'ADMIN_ACCOUNT (admin accounts are created through privileged access): nothing starts.',
  })
  @ApiAdminTierForbidden(
    'operator',
    "an operation's user (the identity its Hub write would change or flag, the one with its " +
      'email) is',
    'Started: { success, message, workflowId, batchId, operationCount, dryRun, trackingUrl }.',
  )
  async startBulkProvisioning(@Body() body: unknown, @AuthUser() user?: AuthUserType) {
    try {
      const parsed = BulkOperationRequestSchema.parse(body);
      // A user naming the admin account source/type or an HR source: 400, nothing starts
      await refuseBulkOperationUsers(parsed.operations, this.identityService);

      // Tenant isolation: the batch and every user in it belong to the caller's tenant.
      // The user objects pass unknown keys through, so a body tenantId is overwritten here.
      const tenantId = getCurrentTenantId();
      const request = {
        ...parsed,
        tenantId,
        operations: parsed.operations.map((op) => ({ ...op, user: { ...op.user, tenantId } })),
      } as BulkOperationRequest;

      // Each operation writes its user to the Hub and its target accounts: a user that names a
      // linked admin identity of a tier the caller's roles may not create is a 403 naming the
      // operations by position and id, audited, and nothing starts
      await this.adminTier.assertMayWriteUsers(
        request.operations.map((op, i) => ({
          entry: `operation ${i + 1} (${op.id})`,
          user: op.user,
        })),
        user,
        'POST /bulk-provisioning/start',
      );

      // SoD: Always use authenticated user for initiatedBy, never from request body: the email,
      // else the principal's id, so the delete approval can tell the initiator from an approver
      const requestWithActor = { ...request, initiatedBy: principalOf(user) };

      // Start workflow
      const workflowId = await this.bulkProvisioningService.startBulkProvisioning(requestWithActor);

      return {
        success: true,
        message: 'Bulk provisioning workflow started',
        workflowId,
        batchId: request.batchId,
        operationCount: request.operations.length,
        dryRun: request.dryRun || false,
        trackingUrl: temporalWorkflowUrl(workflowId),
      };
    } catch (error: unknown) {
      if (error instanceof ZodError) {
        throw new HttpException(
          { message: 'Validation failed', errors: error.errors },
          HttpStatus.BAD_REQUEST,
        );
      }
      // 503: the national IDs could not be removed from the users, nothing started; try again
      if (error instanceof CorrelationConfigUnavailableError) throw error;
      if (error instanceof BadRequestException || error instanceof ForbiddenException) throw error;
      const stack = error instanceof Error ? error.stack : String(error);
      this.logger.error('Failed to start bulk provisioning', stack);
      throw new HttpException('Operation failed', HttpStatus.INTERNAL_SERVER_ERROR);
    }
  }

  /**
   * List running bulk provisioning workflows in the caller's tenant
   */
  @Get('active')
  @Roles('operator')
  @ApiOperation({ summary: 'List active tenant-scoped bulk provisioning workflows' })
  async listActive() {
    const workflows = await this.bulkProvisioningService.listActiveWorkflows();
    return {
      success: true,
      workflows,
    };
  }

  /**
   * Get workflow status and progress
   */
  @Get('status/:workflowId')
  @Roles('operator')
  @ApiOperation({ summary: 'Get workflow status and progress' })
  async getStatus(@Param('workflowId') workflowId: string) {
    try {
      const status = await this.bulkProvisioningService.getWorkflowStatus(workflowId);
      return {
        success: true,
        ...status,
      };
    } catch (error: unknown) {
      const stack = error instanceof Error ? error.stack : String(error);
      this.logger.error('Failed to get workflow status', stack);
      throw new HttpException('Not found', HttpStatus.NOT_FOUND);
    }
  }

  /**
   * Get final workflow results (only when completed)
   */
  @Get('results/:workflowId')
  @Roles('operator')
  @ApiOperation({ summary: 'Get final workflow results (when completed)' })
  async getResults(@Param('workflowId') workflowId: string, @AuthUser() user?: AuthUserType) {
    try {
      const results = await this.bulkProvisioningService.getWorkflowResults(workflowId);

      // Emit DATA_EXPORTED when bulk results are fetched
      const ctx = getRequestContext();
      this.auditService.logFireAndForget({
        action: 'DATA_EXPORTED',
        actor: user?.email ?? 'unknown',
        resourceType: 'workflow',
        resourceId: workflowId,
        resourceName: 'Bulk Provisioning Results',
        description: `Bulk provisioning results exported for workflow ${workflowId}`,
        payload: { metadata: { workflowId } },
        tenantId: ctx?.tenantId ?? 'unknown',
      });

      return {
        success: true,
        results,
      };
    } catch (error: unknown) {
      const stack = error instanceof Error ? error.stack : String(error);
      this.logger.error('Failed to get workflow results', stack);
      throw new HttpException('Not found', HttpStatus.NOT_FOUND);
    }
  }

  /**
   * Get partial results (while workflow is still running)
   */
  @Get('partial-results/:workflowId')
  @Roles('operator')
  @ApiOperation({ summary: 'Get partial results (while workflow is running)' })
  async getPartialResults(@Param('workflowId') workflowId: string) {
    try {
      const results = await this.bulkProvisioningService.getPartialResults(workflowId);
      return {
        success: true,
        results,
      };
    } catch (error: unknown) {
      const stack = error instanceof Error ? error.stack : String(error);
      this.logger.error('Failed to get partial results', stack);
      throw new HttpException('Not found', HttpStatus.NOT_FOUND);
    }
  }

  /**
   * Approve delete operations (sends signal to workflow)
   * SoD: Rejects if approver is the same person who initiated the batch.
   */
  @Post('approve-deletes/:workflowId')
  @Roles('operator')
  @ApiOperation({ summary: 'Approve delete operations (sends signal to workflow)' })
  async approveDeletes(@Param('workflowId') workflowId: string, @AuthUser() user?: AuthUserType) {
    try {
      await this.bulkProvisioningService.approveDeletes(workflowId, principalOf(user));
      return {
        success: true,
        message: 'Delete operations approved',
        workflowId,
        approvedBy: user?.email,
      };
    } catch (error: unknown) {
      const stack = error instanceof Error ? error.stack : String(error);
      this.logger.error('Failed to approve deletes', stack);
      if (
        error instanceof ForbiddenException ||
        error instanceof NotFoundException ||
        error instanceof ConflictException
      ) {
        throw error;
      }
      throw new HttpException('Operation failed', HttpStatus.INTERNAL_SERVER_ERROR);
    }
  }

  /**
   * Cancel a running batch: it stops before its next operation, rolls back what it changed and
   * ends CANCELLED with its results. 409 for a batch that is not running.
   */
  @Post('cancel/:workflowId')
  @Roles('operator')
  @ApiOperation({ summary: 'Cancel a running workflow' })
  async cancelWorkflow(@Param('workflowId') workflowId: string, @AuthUser() user?: AuthUserType) {
    try {
      await this.bulkProvisioningService.cancelWorkflow(workflowId, user?.email ?? 'unknown');
      return {
        success: true,
        // The run stops before its next operation, rolls back what it changed, ends CANCELLED
        message: 'Cancel requested',
        workflowId,
        cancelledBy: user?.email,
      };
    } catch (error: unknown) {
      const stack = error instanceof Error ? error.stack : String(error);
      this.logger.error('Failed to cancel workflow', stack);
      if (error instanceof NotFoundException || error instanceof ConflictException) throw error;
      throw new HttpException('Operation failed', HttpStatus.INTERNAL_SERVER_ERROR);
    }
  }

  /**
   * Helper endpoint to test with sample data
   * (Remove in production)
   */
  @Post('test/sample-batch')
  @UseGuards(DevToolsGuard)
  @Roles('operator')
  @ApiOperation({ summary: 'Create sample test batch (dev only)' })
  async createSampleBatch(@AuthUser() user?: AuthUserType) {
    const sampleOperations: BulkOperation[] = [
      {
        id: 'op-1',
        type: BulkOperationType.CREATE,
        user: {
          sourceSystem: 'TestSystem',
          sourceUserId: 'test-001',
          tenantId: 'test-tenant',
          firstName: 'John',
          lastName: 'Doe',
          email: 'john.doe@test.com',
          status: UserStatus.ACTIVE,
          schemaVersion: '2.0.0',
          createdAt: new Date(),
          updatedAt: new Date(),
        },
        targetSystems: ['entra-id'],
        priority: OperationPriority.NORMAL,
      },
      {
        id: 'op-2',
        type: BulkOperationType.CREATE,
        user: {
          sourceSystem: 'TestSystem',
          sourceUserId: 'test-002',
          tenantId: 'test-tenant',
          firstName: 'Jane',
          lastName: 'Smith',
          email: 'jane.smith@test.com',
          status: UserStatus.ACTIVE,
          schemaVersion: '2.0.0',
          createdAt: new Date(),
          updatedAt: new Date(),
        },
        targetSystems: ['entra-id'],
        priority: OperationPriority.NORMAL,
      },
    ];

    const request: BulkOperationRequest = {
      batchId: `test-batch-${Date.now()}`,
      tenantId: 'test-tenant',
      operations: sampleOperations,
      dryRun: true,
      continueOnError: true,
      batchSize: 5,
      requireApprovalForDeletes: false,
      initiatedBy: 'system-test',
      notes: 'Sample test batch',
    };

    return this.startBulkProvisioning(request, user);
  }
}

/**
 * 400 naming the first operation whose user names `euroid-pam`, `ADMIN_ACCOUNT`, or an HR
 * source of the tenant: the console creates no admin account and cannot forge HR mastery.
 */
async function refuseBulkOperationUsers(
  operations: Array<{ id: string; user: { sourceSystem?: string } & object }>,
  identityService: Pick<IdentityService, 'isHrSource'>,
): Promise<void> {
  const hrCache = new Map<string, boolean>();
  for (let i = 0; i < operations.length; i++) {
    const op = operations[i];
    const reason = adminAccountFieldRefusal(op.user);
    if (reason) {
      throw new BadRequestException(`Not started: operation ${i + 1} (${op.id}). ${reason}`);
    }
    const sourceSystem = op.user.sourceSystem;
    if (typeof sourceSystem === 'string' && sourceSystem.length > 0) {
      let isHr = hrCache.get(sourceSystem);
      if (isHr === undefined) {
        isHr = await identityService.isHrSource(sourceSystem);
        hrCache.set(sourceSystem, isHr);
      }
      if (isHr) {
        throw new BadRequestException(
          `Not started: operation ${i + 1} (${op.id}). ${hrSourceRefusalMessage(sourceSystem)}`,
        );
      }
    }
  }
}

/** Who the caller is for the bulk audit and the delete approval: the email, else the id. */
function principalOf(user: AuthUserType | undefined): string {
  return user?.email || user?.sub || 'unknown';
}
