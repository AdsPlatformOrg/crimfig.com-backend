import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { MfaModule } from '../mfa/mfa.module';
import { AccountDeletionAdminController, AccountDeletionController } from './account-deletion.controller';
import { AccountDeletionService } from './account-deletion.service';
import { AccountDeletionWorker } from './account-deletion.worker';

@Module({ imports: [AuthModule, MfaModule], controllers: [AccountDeletionController, AccountDeletionAdminController], providers: [AccountDeletionService, AccountDeletionWorker] })
export class AccountDeletionModule {}
