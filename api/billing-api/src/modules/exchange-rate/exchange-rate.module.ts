import { Module } from '@nestjs/common';
import { BillingStaffGrants } from '../security/billing-staff-grants';
import { AdminExchangeRateController } from './admin-exchange-rate.controller';
import { CrimfigRateService } from './crimfig-rate.service';
import { ExchangeRateService } from './exchange-rate.service';
import { ExchangeRateController } from './exchange-rate.controller';
import { ExchangeRateWorker } from './exchange-rate.worker';

@Module({
  controllers: [ExchangeRateController, AdminExchangeRateController],
  providers: [BillingStaffGrants, ExchangeRateService, CrimfigRateService, ExchangeRateWorker],
  exports: [CrimfigRateService],
})
export class ExchangeRateModule {}
