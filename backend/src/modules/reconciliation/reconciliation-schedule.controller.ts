import { Body, Controller, Get, Put } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { Roles } from '@infrastructure/auth/roles.decorator';
import { AuthUser } from '@infrastructure/auth/auth-user.decorator';
import type { AuthUser as AuthUserType } from '@infrastructure/auth/auth-user.decorator';
import { ReconciliationScheduleService } from './reconciliation-schedule.service';
import { UpdateReconciliationScheduleSchema } from './dtos/reconciliation-schedule.dto';

/**
 * The tenant's daily reconciliation schedule (docs/ARCHITECTURE.md, Scheduled Runs). An operator
 * reads it: who may start a run sees when the next one is due (the answer holds the notify
 * address, so not a viewer). A policy-admin changes it: a standing control, the address its
 * alerts go to and the switch that lets unattended runs start orphan cleanups. Tenant and actor
 * come from the authenticated user, never from the body.
 */
@ApiTags('Reconciliation')
@ApiBearerAuth('jwt')
@Controller('reconciliation/schedule')
export class ReconciliationScheduleController {
  constructor(private readonly schedule: ReconciliationScheduleService) {}

  @Get()
  @Roles('operator')
  @ApiOperation({
    summary: "Get the tenant's daily reconciliation schedule and its state in Temporal",
  })
  @ApiResponse({ status: 200, description: 'The setting (defaults when none is stored).' })
  @ApiResponse({ status: 403, description: 'Forbidden: requires operator' })
  async getSchedule() {
    return this.schedule.getSetting();
  }

  @Put()
  @Roles('policy-admin')
  @ApiOperation({ summary: "Replace the tenant's daily reconciliation schedule" })
  @ApiResponse({ status: 200, description: 'The stored setting and its schedule state.' })
  @ApiResponse({
    status: 400,
    description:
      'A value that is not a time, not a time zone, an unknown key, or a time zone the ' +
      'Temporal server refuses. Nothing is stored.',
  })
  @ApiResponse({ status: 403, description: 'Forbidden: requires policy-admin' })
  @ApiResponse({
    status: 503,
    description: 'Temporal not reachable, or not in time. Nothing is stored.',
  })
  async updateSchedule(@Body() body: unknown, @AuthUser() user: AuthUserType) {
    const dto = UpdateReconciliationScheduleSchema.parse(body);
    return this.schedule.updateSetting(dto, user.email || user.sub);
  }
}
