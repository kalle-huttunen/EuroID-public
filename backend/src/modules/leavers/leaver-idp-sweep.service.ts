import { Injectable, Logger } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Cron, CronExpression } from '@nestjs/schedule';
import { Model } from 'mongoose';
import { UserStatus } from '@shared/dtos/standard-user.dto';
import { withTenantContext } from '@infrastructure/multi-tenancy/tenant-context.helper';
import { TenantStatusService } from '@infrastructure/multi-tenancy/tenant-status.service';
import type { IdentityDocument } from '../identity/schemas/identity.schema';
import { LEAVER_SYSTEM_ACTOR, LeaverExecutionService } from './leaver-execution.service';
import { LeaverIdpSignalService } from './leaver-idp-signal.service';
import { IDP_LEAVER_SOURCE } from './leaver-signals';

/** Owed IdP deactivations one sweep raises per tenant; the next sweep takes the rest. */
const OWED_PER_TENANT = 100;

/**
 * Every 10 minutes, for each active tenant: raises the IdP deactivations whose report was lost
 * (the process stopped between the save and the event, or the handler failed), and retries the
 * offboarding starts of approved IdP deactivations that failed. No source named scim-inbound ever
 * syncs, so nothing else retries them. HR leaver events keep their retry at the source's next
 * sync. Two instances sweeping at once are safe: the event key and the start's claim decide.
 */
@Injectable()
export class LeaverIdpSweepService {
  private readonly logger = new Logger(LeaverIdpSweepService.name);

  constructor(
    @InjectModel('Identity') private readonly identityModel: Model<IdentityDocument>,
    private readonly signal: LeaverIdpSignalService,
    private readonly execution: LeaverExecutionService,
    private readonly tenantStatus: TenantStatusService,
  ) {}

  @Cron(CronExpression.EVERY_10_MINUTES)
  async sweep(): Promise<{ raised: number; started: number }> {
    // The tenants that have identities: a single-tenant installation has no tenants document
    const tenantIds = (await this.identityModel
      .distinct('tenantId')
      .setOptions({ skipTenantScope: true })
      .exec()) as unknown[];
    const totals = { raised: 0, started: 0 };
    for (const tenantId of tenantIds) {
      if (typeof tenantId !== 'string' || !tenantId.trim()) continue;
      try {
        if (!(await this.tenantStatus.isActive(tenantId))) continue;
        const { raised, started } = await withTenantContext(
          tenantId,
          () => this.sweepTenant(tenantId),
          { actor: LEAVER_SYSTEM_ACTOR },
        );
        totals.raised += raised;
        totals.started += started;
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        this.logger.warn(`[Leavers] IdP sweep failed for tenant ${tenantId}: ${message}`);
      }
    }
    return totals;
  }

  private async sweepTenant(tenantId: string): Promise<{ raised: number; started: number }> {
    // Read through the { tenantId, profile.status } index: a deactivated identity is INACTIVE,
    // or SUSPENDED under the kill switch
    const owed = await this.identityModel
      .find({
        tenantId,
        deletedAt: null,
        'profile.status': { $in: [UserStatus.INACTIVE, UserStatus.SUSPENDED] },
        'metadata.idpDeactivation': { $exists: true },
      })
      .select('_id')
      .limit(OWED_PER_TENANT)
      .lean()
      .exec();
    let raised = 0;
    for (const identity of owed) {
      const identityId = String(identity._id);
      try {
        if ((await this.signal.raise(tenantId, identityId)) === 'raised') raised++;
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        this.logger.warn(`[Leavers] IdP deactivation of ${identityId} not raised: ${message}`);
      }
    }
    const started = await this.execution.startQueued(tenantId, { sourceName: IDP_LEAVER_SOURCE });
    if (raised > 0 || started > 0) {
      this.logger.log(`[Leavers] IdP sweep of ${tenantId}: raised=${raised} started=${started}`);
    }
    return { raised, started };
  }
}
