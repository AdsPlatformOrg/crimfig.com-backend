import { SupportModule } from './modules/support/support.module';
import { ScheduleModule } from '@nestjs/schedule';
import { EmailNewsModule } from './modules/email-news/email-news.module';
import { AccountDeletionModule } from './modules/account-deletion/account-deletion.module';
import { PlatformAccessModule } from './modules/platform-access/platform-access.module';
import { Module } from '@nestjs/common';
import { ThrottlerModule } from '@nestjs/throttler';
import { AuthModule } from './modules/auth/auth.module';
import { OAuthModule } from './modules/oauth/oauth.module';
import { OrganizationsModule } from './modules/organizations/organizations.module';
import { MfaModule } from './modules/mfa/mfa.module';
import { ConsentModule } from './modules/consent/consent.module';
import { TokensModule } from './modules/tokens/tokens.module';
import { DatabaseModule } from './modules/database/database.module';
import { HealthModule } from './modules/health/health.module';
import { EmailModule } from './modules/email/email.module';
import { ErrorMonitorModule } from './modules/error-monitor/error-monitor.module';
import { FinancialAuthorizationModule } from './modules/financial-authorization/financial-authorization.module';

@Module({
  imports: [
    // ─── Rate Limiting ────────────────────────────────────────────────────
    ThrottlerModule.forRoot([
      { name: 'short',  ttl: 1_000,  limit: 10  },   // 10 req/s burst
      { name: 'medium', ttl: 60_000, limit: 100 },   // 100 req/min
    ]),

    ScheduleModule.forRoot(), // Timed jobs

    // ─── Core Modules ─────────────────────────────────────────────────────
    SupportModule,
    PlatformAccessModule,
    AccountDeletionModule,
    EmailNewsModule,
    DatabaseModule,     // Drizzle ORM + PostgreSQL connection (global)
    EmailModule,        // Brevo transactional email (global)
    HealthModule,       // /api/health endpoint

    // ─── Feature Modules ─────────────────────────────────────────────────
    AuthModule,         // Signup, Login, Email verification, Password reset
    OAuthModule,        // /oauth/authorize, /oauth/token, /oauth/userinfo
    TokensModule,       // JWT issuance, refresh, revocation
    MfaModule,          // TOTP enrollment, verification, backup codes
    FinancialAuthorizationModule,
    ConsentModule,      // App-specific Terms acceptance
    OrganizationsModule, // Multi-owner org management + email invites
    ErrorMonitorModule, // Central Platform Admin Error Monitor & Email Outbox (PLAN-0045)
  ],
})
export class AppModule {}
