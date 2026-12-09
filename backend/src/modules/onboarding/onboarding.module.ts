import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { OnboardingController } from './onboarding.controller';
import { OnboardingService } from './onboarding.service';
import { BatchProvisionController } from './batch-provision.controller';
import { BatchProvisionService } from './batch-provision.service';
import { IdentityModule } from '../identity/identity.module';
import { PolicyModule } from '../policy/policy.module';
import { OnboardingTierCheckService } from './onboarding-tier-check.service';
import { EntraConnectorModule } from '../connectors/entra-connector/entra.module';
import { OnboardingEventHandler } from '../../infrastructure/events/handlers/onboarding.handler';
import { SourcesChangedHandler } from '../../infrastructure/events/handlers/sources-changed.handler';
import { JoinerEvent, JoinerEventSchema } from '../joiners/schemas/joiner-event.schema';

@Module({
  imports: [
    IdentityModule,
    // POLICY_DECISION_PORT: the evaluation the tier check reads (OnboardingTierCheckService)
    PolicyModule,
    EntraConnectorModule,
    // Read only: the handlers start no onboarding for an open HR joiner (joiners/open-joiner.ts)
    MongooseModule.forFeature([{ name: JoinerEvent.name, schema: JoinerEventSchema }]),
  ],
  controllers: [OnboardingController, BatchProvisionController],
  providers: [
    OnboardingService,
    OnboardingTierCheckService,
    BatchProvisionService,
    OnboardingEventHandler,
    SourcesChangedHandler,
  ],
  exports: [OnboardingService],
})
export class OnboardingModule {}
