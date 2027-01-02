import {RewardProgramWorker} from '../rewards/reward-program.worker';
import {RewardProgramInternalController} from '../rewards/reward-program-internal.controller';
import {RewardProgramService} from '../rewards/reward-program.service';
import {RewardProgramController} from '../rewards/reward-program.controller';
import { Module } from '@nestjs/common';
import { EcosystemController } from './ecosystem.controller';
import { AdminEnvKeysController } from './admin-env-keys.controller';
import { CampaignEscrowService } from './campaign-escrow.service';
import { WalletModule } from '../wallet/wallet.module';
import { AdClearanceService } from './ad-clearance.service';
import { AdClearanceWorker } from './ad-clearance.worker';
import { RewardRefillService } from './reward-refill.service';
import { AdClearanceController } from './ad-clearance.controller';
import { AdSettlementService } from './ad-settlement.service';
import { AdRejectionService } from './ad-rejection.service';
import { AdRejectionController } from './ad-rejection.controller';
import { BillingStaffGrants } from '../security/billing-staff-grants';
import {AdOpportunityService} from './ad-opportunity.service';
import {AdOpportunityController} from './ad-opportunity.controller';
import {AdOpportunityWorker} from './ad-opportunity.worker';
import { FinancialPolicyController } from '../security/financial-policy.controller';

@Module({
  imports: [WalletModule],
  controllers: [RewardProgramInternalController,RewardProgramController,EcosystemController, AdClearanceController, AdRejectionController,AdOpportunityController, FinancialPolicyController, AdminEnvKeysController],
  providers: [RewardProgramWorker,RewardProgramService,
    CampaignEscrowService,
    AdOpportunityService,
    AdOpportunityWorker,
    AdClearanceService,
    AdClearanceWorker,
    RewardRefillService,
    AdSettlementService,
    AdRejectionService,
    BillingStaffGrants,
  ],
  exports: [BillingStaffGrants],
})
export class EcosystemModule {}

