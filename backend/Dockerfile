# EuroID Backend API: multi-stage production build
FROM node:20-slim AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci

FROM node:20-slim AS builder
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY . .
RUN npm run build

FROM node:20-slim AS runner
WORKDIR /app
ENV NODE_ENV=production
# The image listens on 3001, which deployments map (docker-compose.yml: 3002:3001); without PORT
# the API takes 3004 (main.ts), the port for `npm run start:dev` on a development machine. A PORT
# given at run time (-e, --env-file from backend/.env.example, which sets 3004) replaces it: the
# API then listens there, the health check follows it, and the published port must map to it
# (-p 3002:3004). EXPOSE only documents the default.
ENV PORT=3001
COPY --chown=node:node package.json package-lock.json tsconfig.json ./
RUN npm ci --omit=dev && npm cache clean --force && chown -R node:node /app
COPY --chown=node:node --from=builder /app/dist ./dist
# Migrations run from dist/ (compiled by nest build); the .ts files give migrate-mongo the names
# migration_changelog holds (scripts/load-compiled-migrations.js)
COPY --chown=node:node --from=builder /app/migrations ./migrations
COPY --chown=node:node --from=builder /app/migrate-mongo-config.ts ./
COPY --chown=node:node --from=builder /app/scripts/load-compiled-migrations.js ./scripts/
USER node
EXPOSE 3001
# Reads PORT when the check runs, so it probes the port the API listens on
HEALTHCHECK --interval=30s --timeout=10s --retries=3 --start-period=30s \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 3001) + '/api/v1/health').then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"
CMD ["sh", "-c", "npm run --silent migrate:up:dist && node -r tsconfig-paths/register dist/src/main.js"]
