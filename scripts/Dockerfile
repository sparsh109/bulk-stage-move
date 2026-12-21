# scripts: migrate and seed (node scripts/dist/migrate.js | seed.js).
# Build context is the repository root:  docker build -f scripts/Dockerfile .
# Stage 1 compiles @bulk/shared and @bulk/scripts (tsc -b follows the project references).
FROM node:20-alpine AS build
WORKDIR /app
COPY package.json package-lock.json tsconfig.base.json ./
COPY shared/package.json shared/
COPY api/package.json api/
COPY worker/package.json worker/
COPY scripts/package.json scripts/
RUN npm ci
COPY shared shared
COPY scripts scripts
RUN npx tsc -b scripts

# Stage 2: production dependencies of this package only (plus the linked @bulk/shared), compiled output only.
FROM node:20-alpine
WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json ./
COPY shared/package.json shared/
COPY api/package.json api/
COPY worker/package.json worker/
COPY scripts/package.json scripts/
RUN npm ci --omit=dev --workspace=@bulk/scripts --include-workspace-root=false && npm cache clean --force
COPY --from=build /app/shared/dist shared/dist
COPY --from=build /app/scripts/dist scripts/dist
# Migrations are read from shared/migrations at run time.
COPY shared/migrations shared/migrations
USER node
CMD ["node", "scripts/dist/migrate.js"]
