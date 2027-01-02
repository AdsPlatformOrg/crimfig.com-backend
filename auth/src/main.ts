// CrimFig officially launched on November 23, 2026.
import {
  errorMonitorBoundary,
  dashboardOrigins,
  isApiDocsEnabled,
  registerApiWelcomeRoute,
  applyOpenApiAuthRequirements,
} from '@crimfig/shared';
import {ErrorMonitorService} from './modules/error-monitor/error-monitor.service';
import 'reflect-metadata';
import * as dotenv from 'dotenv';
dotenv.config();

import { NestFactory } from '@nestjs/core';
import { ValidationPipe, VersioningType, Logger, ShutdownSignal } from '@nestjs/common';
import { SwaggerModule, DocumentBuilder } from '@nestjs/swagger';
import cookieParser from 'cookie-parser';
import helmet from 'helmet';
import { AppModule } from './app.module';
import { config } from './config/config';

const logger = new Logger('Bootstrap');

async function bootstrap() {
  // Migrations are controlled release operations, never repeated on process startup.
  const app = await NestFactory.create(AppModule, {
    rawBody: true, // Mailchimp signs the exact bytes it sends.
    logger: config.IS_PRODUCTION ? ['error', 'warn', 'log'] : ['error', 'warn', 'log', 'debug', 'verbose'],
  });

  // ─── Graceful Shutdown ─────────────────────────────────────────────────────
  // Enables NestJS lifecycle hooks (OnModuleDestroy) so Redis, DB pools, and
  // NATS connections are cleanly closed before the process exits.
  // Critical for zero-downtime rolling deployments — in-flight requests finish,
  // new requests are rejected, then the process exits cleanly.
  app.enableShutdownHooks([ShutdownSignal.SIGINT, ShutdownSignal.SIGTERM]);
  app.use(errorMonitorBoundary('auth-api',app.get(ErrorMonitorService)));

  // ─── Security Middleware ───────────────────────────────────────────────────
  app.use(
    helmet({
      crossOriginResourcePolicy: { policy: 'cross-origin' },
      crossOriginOpenerPolicy: { policy: 'unsafe-none' },
    }),
  );
  const cookieParserFn = (cookieParser as any).default || cookieParser;
  app.use(cookieParserFn());

  // ─── CORS ─────────────────────────────────────────────────────────────────
  app.enableCors({
    origin: dashboardOrigins(config.IS_PRODUCTION),
    credentials: true,
    maxAge: 600, // Browsers may reuse the preflight answer for 10 minutes.
    exposedHeaders:['X-Request-Id','X-Correlation-Id'],
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS', 'HEAD'],
    allowedHeaders: [
      'Content-Type',
      'X-Request-Id',
      'X-Correlation-Id',
      'Authorization',
      'X-Requested-With',
      'Accept',
      'Origin',
      'sec-ch-ua',
      'sec-ch-ua-mobile',
      'sec-ch-ua-platform',
    ],
  });

  // ─── Global Validation Pipe ───────────────────────────────────────────────
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
      transformOptions: { enableImplicitConversion: true },
    }),
  );

  // ─── API Versioning & Prefix ──────────────────────────────────────────────
  app.enableVersioning({ type: VersioningType.URI, defaultVersion: '1' });
  app.setGlobalPrefix('api');

  // ─── Swagger (dev + staging only) ─────────────────────────────────────────
  const docsEnabled = isApiDocsEnabled(config.IS_PRODUCTION);
  if (docsEnabled) {
    const document = applyOpenApiAuthRequirements(
      app,
      SwaggerModule.createDocument(
        app,
        new DocumentBuilder()
          .setTitle('CrimFig Auth API')
          .setDescription('OAuth2/OIDC, JWT, MFA, Organization & Consent management')
          .setVersion('1.0')
          .addBearerAuth()
          .addCookieAuth('crimfig_rt')
          .build(),
      ),
      { globalPrefix: 'api', defaultVersion: '1', defaultRequireBearerAuth: false },
    );
    SwaggerModule.setup('api/docs', app, document, {
      swaggerOptions: { persistAuthorization: true },
    });
    logger.log(`📖 Swagger docs: http://localhost:${config.PORT}/api/docs`);
  }

  registerApiWelcomeRoute(app, {
    service: 'CrimFig Auth API',
    code: 'auth-api',
    description: 'OAuth2/OIDC, JWT, MFA, Organization & Consent management',
    version: '1.0',
    docsEnabled,
  });

  await app.listen(config.PORT);
  logger.log(`🚀 CrimFig Auth API running — port ${config.PORT} [${config.NODE_ENV}]`);
}

bootstrap().catch((err) => {
  new Logger('Bootstrap').error('Fatal startup error', err);
  process.exit(1);
});
