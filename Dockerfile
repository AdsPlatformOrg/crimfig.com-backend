# Multi-stage Dockerfile for CrimFig Auth API on Railway
FROM node:22-alpine AS builder

WORKDIR /app

# Enable pnpm
RUN corepack enable && corepack prepare pnpm@9.15.0 --activate

# Copy monorepo manifests
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json turbo.json ./
COPY shared/package.json ./shared/
COPY database/package.json ./database/
COPY auth/package.json ./auth/
COPY audit/package.json ./audit/
COPY api/ads-api/package.json ./api/ads-api/
COPY api/billing-api/package.json ./api/billing-api/
COPY api/chat-api/package.json ./api/chat-api/
COPY api/notifications-api/package.json ./api/notifications-api/
COPY api/reels-api/package.json ./api/reels-api/
COPY api/stream-api/package.json ./api/stream-api/

# Install dependencies
RUN pnpm install --frozen-lockfile

# Copy source trees
COPY shared ./shared
COPY database ./database
COPY auth ./auth
COPY api/ads-api ./api/ads-api
COPY api/billing-api ./api/billing-api
COPY scripts/compiled-runtime-smoke.cjs ./scripts/compiled-runtime-smoke.cjs
COPY scripts/no-local-only.cjs ./scripts/no-local-only.cjs
COPY scripts/keep-staging-only.cjs ./scripts/keep-staging-only.cjs
COPY scripts/deployment-db-preflight.cjs ./scripts/deployment-db-preflight.cjs
COPY scripts/release-migrate.cjs ./scripts/release-migrate.cjs
COPY scripts/validate-migration-registry.cjs ./scripts/validate-migration-registry.cjs
RUN node scripts/validate-migration-registry.cjs

# Railway fills these in. Without them, unreleased staging code is deleted before the build (PLAN-0221).
ARG RAILWAY_ENVIRONMENT_NAME
ARG RAILWAY_ENVIRONMENT_ID
RUN node scripts/keep-staging-only.cjs

# Build packages in dependency order
RUN pnpm --filter @crimfig/shared build
RUN pnpm --filter @crimfig/database build
RUN pnpm --filter @crimfig/auth-api build
RUN pnpm --filter @crimfig/ads-api build
RUN pnpm --filter @crimfig/billing-api build
RUN node scripts/compiled-runtime-smoke.cjs
RUN node scripts/no-local-only.cjs

# Runner stage
FROM node:22-alpine AS runner

WORKDIR /app

ENV NODE_ENV=production
ENV PORT=4000

RUN corepack enable && corepack prepare pnpm@9.15.0 --activate

# Copy compiled artifacts, workspace packages, schemas and migrations
COPY --from=builder /app ./

EXPOSE 4000

HEALTHCHECK --interval=15s --timeout=5s --start-period=10s --retries=3 \
  CMD wget --no-verbose --tries=1 --spider http://127.0.0.1:${PORT}/api/v1/health || exit 1

# Schema changes run as one controlled release operation, never on every process restart.
CMD ["node", "auth/dist/auth/src/main.js"]
