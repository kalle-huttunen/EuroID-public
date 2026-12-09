import { Controller, Get, NotFoundException, Param } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { Roles } from '@infrastructure/auth/roles.decorator';
import { getCurrentTenantId } from '@infrastructure/multi-tenancy/tenant-context.helper';
import { ParseObjectIdPipe } from '@shared/pipes/parse-object-id.pipe';
import { LinkedAdminAccessOverviewService } from './linked-admin-access-overview.service';
import { LinkedAdminAccessReadCache } from './linked-admin-access-read-cache';

/**
 * What a person's linked admin accounts are granted and hold (the Access tab's panel, asked on
 * demand). `operator`: the call makes EuroID read the target systems, which no other read of the
 * identity page does. Tenant from the authenticated user.
 */
@ApiTags('Identity')
@ApiBearerAuth('jwt')
@Controller('identity')
export class LinkedAdminAccessController {
  constructor(
    private readonly overview: LinkedAdminAccessOverviewService,
    private readonly cache: LinkedAdminAccessReadCache,
  ) {}

  @Get(':id/access/admin-accounts')
  @Roles('operator')
  @ApiOperation({
    summary: "What a person's linked admin accounts are granted and hold, read from the targets",
    description:
      'Per live linked admin account: its tier, how each provisioned system was read, and one ' +
      'row per entitlement the policies grant the tier or the account holds, with its status. ' +
      'Reads Entra ID, Active Directory, Okta and SCIM at most once per identity in ' +
      'PAM_ADMIN_ACCESS_READ_CACHE_MS (60 seconds by default); meanwhile the stored answer is ' +
      'returned with its readAt and nextReadAt.',
  })
  @ApiResponse({ status: 200, description: 'The overview (AdminAccessOverview with nextReadAt).' })
  @ApiResponse({ status: 403, description: 'Below the operator role.' })
  @ApiResponse({ status: 404, description: 'Identity not found in this tenant.' })
  async read(@Param('id', ParseObjectIdPipe) id: string) {
    const tenantId = getCurrentTenantId();
    const answer = await this.cache.read(tenantId, id, () => this.overview.forPerson(id, tenantId));
    if (!answer) throw new NotFoundException('Identity not found in this tenant.');
    return answer;
  }
}
