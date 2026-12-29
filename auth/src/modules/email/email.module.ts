import { Module, Global } from '@nestjs/common';
import { EmailService } from './email.service';
import { SecurityEmailWorker } from './security-email.worker';

@Global()
@Module({
  providers: [EmailService, SecurityEmailWorker],
  exports: [EmailService],
})
export class EmailModule {}
