import { Module } from '@nestjs/common';
import { PromotersService } from './promoters.service';
import { PromotersController } from './promoters.controller';
import { WordPressInstallationsController } from './wordpress-installations.controller';
import { WordPressInstallationsService } from './wordpress-installations.service';

@Module({
  controllers: [PromotersController, WordPressInstallationsController],
  providers: [PromotersService, WordPressInstallationsService],
  exports: [PromotersService, WordPressInstallationsService],
})
export class PromotersModule {}
