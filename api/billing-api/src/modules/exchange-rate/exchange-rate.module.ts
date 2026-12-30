import { Module } from '@nestjs/common';
import { ExchangeRateService } from './exchange-rate.service';
import { ExchangeRateController } from './exchange-rate.controller';
import { ExchangeRateWorker } from './exchange-rate.worker';

@Module({
  controllers: [ExchangeRateController],
  providers: [ExchangeRateService, ExchangeRateWorker],
  exports: [ExchangeRateService],
})
export class ExchangeRateModule {}
