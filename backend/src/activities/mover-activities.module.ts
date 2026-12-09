/**
 * Mover Activities Module
 *
 * Provides Temporal activities for the Mover workflow (role/department change, re-evaluation):
 * MoverActivities on the default queue, MoverAccessActivities (applyMoverAccess) on the Entra ID,
 * AD, Okta and SCIM queues (worker.ts registers it there). The backfilled access baseline check:
 * BaselineVerificationActivities on the default queue, BaselineAccessActivities (readHeldAccess,
 * removeHeldAccess) on the same four connector queues. The linked admin step:
 * MoverLinkedAdminActivities (planLinkedAdminChange, recordLinkedAdminOutcome) on the default
 * queue, MoverLinkedAdminAccessActivities (removeLinkedAdminAccess) on the four connector queues.
 */
import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { MongooseModule } from '@nestjs/mongoose';
import { pamConfig } from '../infrastructure/config/pam.config';
import { MoverActivities } from './mover.activities';
import { MoverAccessActivities } from './mover-access.activities';
import { ConfigActivities } from './config.activities';
import { ConnectorActivitiesModule } from './connector-activities.module';
import { MoverTargetAccessService } from '../modules/mover/mover-target-access.service';
import { MoverTargetAccounts } from '../modules/mover/mover-target-accounts.service';
import { MoverHeldAccessService } from '../modules/mover/mover-held-access.service';
import { BaselineCheckService } from '../modules/mover/baseline-check.service';
import { BaselineVerificationStore } from '../modules/mover/baseline-verification.store';
import {
  BaselineVerification,
  BaselineVerificationSchema,
} from '../modules/mover/schemas/baseline-verification.schema';
import { Identity, IdentitySchema } from '../modules/identity/schemas/identity.schema';
import { BaselineVerificationActivities } from './baseline-verification.activities';
import { BaselineAccessActivities } from './baseline-access.activities';
import { LinkedAdminChangeService } from '../modules/mover/linked-admin-change.service';
import { LinkedAdminAccessService } from '../modules/mover/linked-admin-access.service';
import { LinkedAdminHeldAccessService } from '../modules/mover/linked-admin-held-access.service';
import { LinkedAdminAccessOverviewService } from '../modules/mover/linked-admin-access-overview.service';
import { MoverLinkedAdminActivities } from './mover-linked-admin.activities';
import { MoverLinkedAdminAccessActivities } from './mover-linked-admin-access.activities';
import { EventsModule } from '../infrastructure/events/events.module';
import { IdentityModule } from '../modules/identity/identity.module';
import { PolicyModule } from '../modules/policy/policy.module';
import { BlueprintsModule } from '../modules/blueprints/blueprints.module';
import { AdConnectorModule } from '../modules/connectors/ad-connector/ad.module';
import { EntraConnectorModule } from '../modules/connectors/entra-connector/entra.module';
import { OktaConnectorModule } from '../modules/connectors/okta-connector/okta.module';
import { ScimConnectorModule } from '../modules/connectors/scim-connector/scim.module';
import {
  AccessRequest,
  AccessRequestSchema,
} from '../modules/access-requests/schemas/access-request.schema';
import {
  EntitlementCatalog,
  EntitlementCatalogSchema,
} from '../modules/entitlement-catalog/schemas/entitlement-catalog.schema';

@Module({
  imports: [
    EventsModule,
    IdentityModule,
    PolicyModule, // PolicyActivities.evaluateUser for evaluateMoverChange
    // EntraActivities.provisionUserToEntra for the Entra ID change; EntraEntitlementChanges for
    // the baseline check's removals
    ConnectorActivitiesModule,
    EntraConnectorModule, // EntraService: MoverTargetAccounts finds the Entra ID account
    AdConnectorModule,
    OktaConnectorModule,
    ScimConnectorModule,
    BlueprintsModule, // ConfigActivities reads the Entra ID, AD and SCIM configs from the canvas
    ConfigModule.forFeature(pamConfig), // the read timeout of what an admin account holds
    // Read only: evaluateMoverChange keeps what an active access request grants, also where a
    // policy names it by the catalog's name for it
    MongooseModule.forFeature([
      { name: AccessRequest.name, schema: AccessRequestSchema },
      { name: EntitlementCatalog.name, schema: EntitlementCatalogSchema },
      // The baseline check's work state, and the identities it lists by their marker
      { name: BaselineVerification.name, schema: BaselineVerificationSchema },
      { name: Identity.name, schema: IdentitySchema },
    ]),
  ],
  providers: [
    MoverActivities,
    MoverAccessActivities,
    MoverTargetAccessService,
    MoverTargetAccounts,
    ConfigActivities,
    MoverHeldAccessService,
    BaselineCheckService,
    BaselineVerificationStore,
    BaselineVerificationActivities,
    BaselineAccessActivities,
    LinkedAdminChangeService,
    LinkedAdminAccessService,
    LinkedAdminHeldAccessService,
    LinkedAdminAccessOverviewService,
    MoverLinkedAdminActivities,
    MoverLinkedAdminAccessActivities,
  ],
  exports: [
    MoverActivities,
    MoverAccessActivities,
    BaselineVerificationActivities,
    BaselineAccessActivities,
    MoverLinkedAdminActivities,
    MoverLinkedAdminAccessActivities,
    // The Access tab's overview of a person's admin side (MoverModule) and access review
    // activation (AccessReviewModule)
    LinkedAdminAccessOverviewService,
    // The removal an access review's revoke of an admin-side entitlement takes (AccessReviewModule)
    LinkedAdminAccessService,
  ],
})
export class MoverActivitiesModule {}
