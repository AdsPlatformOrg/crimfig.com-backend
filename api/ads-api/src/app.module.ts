import { AdsOperationsModule } from './modules/ads-operations/ads-operations.module';
import { APP_GUARD, APP_INTERCEPTOR, Reflector } from '@nestjs/core';
import { PrivateRiskInterceptor } from './modules/security/private-risk.interceptor';
import { DashboardAuthModule, ErrorMonitorCaptureInterceptor, DurableErrorMonitorSink, ErrorMonitorMetadataGuard } from '@crimfig/shared';
import { AdsAccessGuard } from './modules/security/ads-access.guard';
import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { ScheduleModule } from '@nestjs/schedule';
import { DatabaseModule } from './modules/database/database.module';
import { CampaignsModule } from './modules/campaigns/campaigns.module';
import { LocationsModule } from './modules/locations/locations.module';
import { PromotersModule } from './modules/promoters/promoters.module';
import { VerificationModule } from './modules/verification/verification.module';
import { DeliveryModule } from './modules/delivery/delivery.module';
import { AnalyticsModule } from './modules/analytics/analytics.module';
import { HealthModule } from './modules/health/health.module';
import { BillingModule } from './modules/billing/billing.module';
import { ModerationModule } from './modules/moderation/moderation.module';
import { AccountDeletionModule } from './modules/account-deletion/account-deletion.module';
import { UploadsModule } from './modules/uploads/uploads.module';
import { ConversionsModule } from './modules/conversions/conversions.module';
import { DisputesModule } from './modules/disputes/disputes.module';
import { EcosystemModule } from './modules/ecosystem/ecosystem.module';
import { AdstationModule } from './modules/adstation/adstation.module';
import { PoliticalAdsModule } from './modules/political-ads/political-ads.module';
import { AdvertiserMilestonesModule } from './modules/advertiser-milestones/advertiser-milestones.module';
import { SchedulingModule } from './modules/scheduling/scheduling.module';
import { ReportAccessModule } from './modules/report-access/report-access.module';
import { localFeatureModules, stagingFeatureModules } from './local-features';
import { ReportAuditInterceptor } from './modules/report-access/report-audit.interceptor';

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true }),
    ScheduleModule.forRoot(),
    DatabaseModule,
    DashboardAuthModule,
    CampaignsModule,
    LocationsModule,
    PromotersModule,
    VerificationModule,
    DeliveryModule,
    AnalyticsModule,
    HealthModule,
    BillingModule,
    ModerationModule,
    UploadsModule,
    AccountDeletionModule,
    ConversionsModule,
    DisputesModule,
    EcosystemModule,
    AdstationModule,
    PoliticalAdsModule,
    AdsOperationsModule,
    AdvertiserMilestonesModule,
    SchedulingModule,
    ReportAccessModule,
    ...localFeatureModules(),
    ...stagingFeatureModules(),
  ],
  providers: [
    {provide:DurableErrorMonitorSink,useFactory:(db:any)=>new DurableErrorMonitorSink(db,'ads-api'),inject:['DATABASE_CONNECTION']},
    {provide:APP_GUARD,useClass:ErrorMonitorMetadataGuard},
    { provide: APP_GUARD, useClass: AdsAccessGuard },
    { provide: APP_INTERCEPTOR, useClass: ReportAuditInterceptor },
    { provide: APP_INTERCEPTOR, useClass: PrivateRiskInterceptor },
    {
      provide: APP_INTERCEPTOR,
      useFactory: (reflector: Reflector, sink:DurableErrorMonitorSink) => new ErrorMonitorCaptureInterceptor('ads-api', reflector, sink),
      inject: [Reflector,DurableErrorMonitorSink],
    },
  ],
})
export class AppModule {}
