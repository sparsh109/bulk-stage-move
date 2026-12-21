# api: the HTTP server.
# Build context is the repository root:  docker build -f api/Dockerfile .
# Stage 1 compiles @bulk/shared and @bulk/api (tsc -b follows the project references).
FROM node:20-alpine AS build
WORKDIR /app
COPY package.json package-lock.json tsconfig.base.json ./
COPY shared/package.json shared/
COPY api/package.json api/
COPY worker/package.json worker/
COPY scripts/package.json scripts/
RUN npm ci
COPY shared shared
COPY api api
RUN npx tsc -b api

# Stage 2: production dependencies of this package only (plus the linked @bulk/shared), compiled output only.
FROM node:20-alpine
WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json ./
COPY shared/package.json shared/
COPY api/package.json api/
COPY worker/package.json worker/
COPY scripts/package.json scripts/
RUN npm ci --omit=dev --workspace=@bulk/api --include-workspace-root=false && npm cache clean --force
COPY --from=build /app/shared/dist shared/dist
COPY --from=build /app/api/dist api/dist
EXPOSE 3000
USER node
CMD ["node", "api/dist/bootstrap.js"]
