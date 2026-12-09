/**
 * Data Retention Controller
 *
 * Admin endpoints for retention policy enforcement.
 * POST /api/v1/dev/retention/purge-deleted — super-admin only.
 */

import {
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Logger,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiQuery, ApiResponse, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import { AuthUser } from '@infrastructure/auth/auth-user.decorator';
import type { AuthUser as AuthUserType } from '@infrastructure/auth/auth-user.decorator';
import { Roles } from '@infrastructure/auth/roles.decorator';
import { getRequestContext } from '@infrastructure/middleware/get-request-context';
import { AuditService } from '@modules/audit/audit.service';
import { DevToolsGuard } from '@modules/dev-tools/dev-tools.guard';
import { DataRetentionService } from './data-retention.service';

const RetentionQuerySchema = z.object({
  retentionDays: z.coerce.number().int().min(1).max(3650).optional(),
});

@ApiTags('Dev Tools')
@ApiBearerAuth('jwt')
@UseGuards(DevToolsGuard)
@Controller('dev/retention')
export class DataRetentionController {
  private readonly logger = new Logger(DataRetentionController.name);

  constructor(
    private readonly dataRetentionService: DataRetentionService,
    private readonly auditService: AuditService,
  ) {}

  @Post('purge-deleted')
  @HttpCode(HttpStatus.OK)
  @Roles('super-admin')
  @ApiOperation({ summary: 'Purge soft-deleted identities (hard delete after retention period)' })
  @ApiQuery({
    name: 'retentionDays',
    required: false,
    type: Number,
    description: 'Override retention days (default: IDENTITY_SOFT_DELETE_RETENTION_DAYS)',
  })
  @ApiResponse({ status: 200, description: 'Purge completed.' })
  @ApiResponse({ status: 400, description: 'Invalid retentionDays parameter.' })
  @ApiResponse({ status: 401, description: 'Unauthorized.' })
  @ApiResponse({ status: 403, description: 'Forbidden — requires super-admin.' })
  async purgeDeleted(
    @Query('retentionDays') retentionDays?: string,
    @AuthUser() authUser?: AuthUserType,
  ) {
    const { retentionDays: days } = RetentionQuerySchema.parse(
      retentionDays !== undefined ? { retentionDays } : {},
    );
    const result = await this.dataRetentionService.purgeDeletedIdentities(days);
    const ctx = getRequestContext();
    const tenantId = ctx?.tenantId ?? authUser?.tenantId ?? 'unknown';
    await this.auditService.log({
      action: 'DATA_RETENTION_PURGE',
      severity: 'warning',
      actor: authUser?.email ?? 'unknown',
      resourceType: 'data_retention',
      resourceId: tenantId,
      resourceName: 'Soft-deleted identities purge',
      description: `Purged ${result.usersPurged} users, ${result.identitiesPurged} identities (cutoff: ${result.cutoffDate.toISOString()})`,
      payload: {
        metadata: {
          retentionDays: days ?? null,
          usersPurged: result.usersPurged,
          identitiesPurged: result.identitiesPurged,
          cutoffDate: result.cutoffDate.toISOString(),
        },
      },
      tenantId,
    });
    this.logger.log(
      `[Retention] Purged ${result.usersPurged} users, ${result.identitiesPurged} identities (cutoff: ${result.cutoffDate.toISOString()})`,
    );
    return { success: true, ...result };
  }

  @Post('dry-run')
  @HttpCode(HttpStatus.OK)
  @Roles('super-admin')
  @ApiOperation({ summary: 'Dry-run: report what would be purged without deleting' })
  @ApiQuery({
    name: 'retentionDays',
    required: false,
    type: Number,
    description: 'Override retention days',
  })
  @ApiResponse({ status: 200, description: 'Dry-run report.' })
  @ApiResponse({ status: 400, description: 'Invalid retentionDays parameter.' })
  async dryRun(@Query('retentionDays') retentionDays?: string) {
    const { retentionDays: days } = RetentionQuerySchema.parse(
      retentionDays !== undefined ? { retentionDays } : {},
    );
    return this.dataRetentionService.runRetentionChecks(days);
  }

  @Get('config')
  @Roles('viewer')
  @ApiOperation({ summary: 'Get current retention configuration from env' })
  @ApiResponse({ status: 200, description: 'Retention config.' })
  async getConfig() {
    return this.dataRetentionService.getRetentionConfig();
  }
}
