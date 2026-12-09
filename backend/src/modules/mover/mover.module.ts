import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { MoverService } from './mover.service';
import { AccessReevaluationService } from './access-reevaluation.service';
import { AccessReevaluationController } from './access-reevaluation.controller';
import { ReviewExclusionLiftService } from './review-exclusion-lift.service';
import { ReviewExclusionLiftController } from './review-exclusion-lift.controller';
import { MoverEventHandler } from '../../infrastructure/events/handlers/mover.handler';
import { MoverTimelineHandler } from '../../infrastructure/events/handlers/mover-timeline.handler';
import { IdentityModule } from '../identity/identity.module';
import { PolicyModule } from '../policy/policy.module';
import { Identity, IdentitySchema } from '../identity/schemas/identity.schema';
import { LeaverEvent, LeaverEventSchema } from '../leavers/schemas/leaver-event.schema';
import { MoverPolicy, MoverPolicySchema } from './schemas/mover-policy.schema';
import {
  AccessRequest,
  AccessRequestSchema,
} from '../access-requests/schemas/access-request.schema';
import {
  EntitlementCatalog,
  EntitlementCatalogSchema,
} from '../entitlement-catalog/schemas/entitlement-catalog.schema';
import { MoverBatch, MoverBatchSchema } from './schemas/mover-batch.schema';
import { MoverBatchItem, MoverBatchItemSchema } from './schemas/mover-batch-item.schema';
import { HrMoverPolicyService } from './hr-mover-policy.service';
import { HrMoverExecutionService } from './hr-mover-execution.service';
import { HrMoverDetectionService } from './hr-mover-detection.service';
import { HrMoverBatchService } from './hr-mover-batch.service';
import { HrMoverSyncHandler } from './hr-mover-sync.handler';
import { HrMoversController } from './hr-movers.controller';
import {
  BaselineVerification,
  BaselineVerificationSchema,
} from './schemas/baseline-verification.schema';
import { BaselineVerificationStore } from './baseline-verification.store';
import { BaselineVerificationService } from './baseline-verification.service';
import { BaselineVerificationController } from './baseline-verification.controller';
import { LinkedAdminChangeService } from './linked-admin-change.service';
import { BlueprintsModule } from '../blueprints/blueprints.module';
import { ConfigActivities } from '../../activities/config.activities';
import { ConfigModule } from '@nestjs/config';
import { pamConfig } from '../../infrastructure/config/pam.config';
import { MoverActivitiesModule } from '../../activities/mover-activities.module';
import { LinkedAdminAccessController } from './linked-admin-access.controller';
import { LinkedAdminAccessReadCache } from './linked-admin-access-read-cache';

/**
 * Mover: access changes for provisioned identities. Starts the mover workflow on an attribute
 * change (MoverEventHandler), an operator's re-evaluation (AccessReevaluationController, which
 * also previews it) or an HR sync that moved someone (HrMoverSyncHandler, pausing mass changes
 * for approval: HrMoversController), and puts mover runs on the identity timeline
 * (MoverTimelineHandler). Lifting an access review exclusion starts the same re-evaluation
 * (ReviewExclusionLiftController). The check of access baselines a migration backfilled, and a
 * policy-admin's decision on what it found (BaselineVerificationController). What a person's linked admin
 * accounts are granted and hold (LinkedAdminAccessController). See docs/ARCHITECTURE.md.
 */
@Module({
  imports: [
    IdentityModule,
    PolicyModule, // POLICY_DECISION_PORT for the preview, ReviewExclusionService for the lift
    BlueprintsModule, // ConfigActivities: the preview's linked admin steps take the active targets
    // The overview of a person's admin accounts (LinkedAdminAccessOverviewService) and the cache
    // time of its read
    MoverActivitiesModule,
    ConfigModule.forFeature(pamConfig),
    MongooseModule.forFeature([
      { name: Identity.name, schema: IdentitySchema },
      // Read only: identities an HR leaver is offboarding get no HR mover run.
      { name: LeaverEvent.name, schema: LeaverEventSchema },
      // Read only: the access preview keeps what an active access request grants.
      { name: AccessRequest.name, schema: AccessRequestSchema },
      // Read only: the catalog's name for a requested entitlement (activeRequestGrants)
      { name: EntitlementCatalog.name, schema: EntitlementCatalogSchema },
      { name: MoverPolicy.name, schema: MoverPolicySchema },
      { name: MoverBatch.name, schema: MoverBatchSchema },
      { name: MoverBatchItem.name, schema: MoverBatchItemSchema },
      { name: BaselineVerification.name, schema: BaselineVerificationSchema },
    ]),
  ],
  controllers: [
    AccessReevaluationController,
    HrMoversController,
    ReviewExclusionLiftController,
    BaselineVerificationController,
    LinkedAdminAccessController,
  ],
  providers: [
    MoverService,
    AccessReevaluationService,
    ReviewExclusionLiftService,
    MoverEventHandler,
    MoverTimelineHandler,
    HrMoverPolicyService,
    HrMoverExecutionService,
    HrMoverDetectionService,
    HrMoverBatchService,
    HrMoverSyncHandler,
    BaselineVerificationStore,
    BaselineVerificationService,
    LinkedAdminChangeService, // the access preview's privileged side (read only)
    ConfigActivities, // the canvas's active target systems for that side (read only)
    LinkedAdminAccessReadCache, // the Access tab's read of a person's admin side
  ],
  exports: [MoverService],
})
export class MoverModule {}
