import { Body, Controller, Get, HttpCode, Param, Post, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { Roles } from '@infrastructure/auth/roles.decorator';
import { AuthUser } from '@infrastructure/auth/auth-user.decorator';
import type { AuthUser as AuthUserType } from '@infrastructure/auth/auth-user.decorator';
import { ParseObjectIdPipe } from '@shared/pipes/parse-object-id.pipe';
import { BaselineVerificationService } from './baseline-verification.service';
import {
  DecideBaselineVerificationSchema,
  ListBaselineVerificationsQuerySchema,
  RunBaselineCheckSchema,
} from './dto/baseline-verification.dto';

/** The audited actor of an admin decision: the authenticated user, never the request body. */
function actorOf(user: AuthUserType): string {
  return user.email || user.sub;
}

/**
 * The check of access baselines a migration backfilled: its overview, the start of the tenant's
 * pass (read only: it changes no target), and a policy-admin's decision per identity, which
 * removes the approved findings a fresh check still finds. Tenant from the authenticated user
 * (TenantContextInterceptor); policy-admin and super-admin only, like the mover batches.
 */
@ApiTags('Movers')
@ApiBearerAuth('jwt')
@Controller('movers/baseline-verification')
@Roles('policy-admin')
export class BaselineVerificationController {
  constructor(private readonly service: BaselineVerificationService) {}

  @Get()
  @ApiOperation({
    summary: 'Backfilled access baselines: how many await the check, and the records to decide',
  })
  @ApiResponse({
    status: 200,
    description:
      'unverified, counts per status, running (null when Temporal cannot be asked), a page of ' +
      'records with each identity name, email, findings and what could not be read.',
  })
  @ApiResponse({ status: 403, description: 'Forbidden: requires policy-admin' })
  async overview(@Query() query: unknown) {
    return this.service.overview(ListBaselineVerificationsQuerySchema.parse(query ?? {}));
  }

  @Post('run')
  @HttpCode(202)
  @ApiOperation({
    summary: 'Start the check of the backfilled access baselines: reads accounts, changes nothing',
  })
  @ApiResponse({ status: 202, description: '{ workflowId } of the started check.' })
  @ApiResponse({
    status: 409,
    description: 'A check is running, or no access baseline awaits verification.',
  })
  async run(@Body() body: unknown, @AuthUser() user: AuthUserType) {
    RunBaselineCheckSchema.parse(body ?? {});
    return this.service.start(actorOf(user));
  }

  @Post(':identityId/decide')
  @HttpCode(202)
  @ApiOperation({
    summary: 'Remove the listed findings of one identity and keep the rest',
  })
  @ApiResponse({ status: 202, description: '{ workflowId } of the started removal.' })
  @ApiResponse({ status: 400, description: 'A removal that is no finding of the identity.' })
  @ApiResponse({ status: 404, description: 'No backfilled baseline for this identity.' })
  @ApiResponse({
    status: 409,
    description:
      'A decision for the identity is being applied, nothing awaits a decision, or a later ' +
      'check replaced the findings since checkedAt (review them again).',
  })
  async decide(
    @Param('identityId', ParseObjectIdPipe) identityId: string,
    @Body() body: unknown,
    @AuthUser() user: AuthUserType,
  ) {
    return this.service.decide(
      identityId,
      DecideBaselineVerificationSchema.parse(body ?? {}),
      actorOf(user),
    );
  }
}
