# One image, two roles (api / worker) plus migrate, seed and test: same code, different commands.
FROM node:20-alpine AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci

FROM node:20-alpine AS app
WORKDIR /app
ENV NODE_ENV=production
# Dev dependencies are kept on purpose: tsx runs migrate/seed, jest runs the test service.
COPY --from=deps /app/node_modules ./node_modules
COPY . .
RUN npm run build
EXPOSE 3000
CMD ["node", "dist/apps/api/main.js"]
