# Build from the repository root: docker build -f deploy/backend.Dockerfile .
FROM node:24-bookworm-slim AS deps
WORKDIR /app/backend
COPY backend/package.json backend/package-lock.json ./
# tsx needs its esbuild binary, which npm places without running install scripts.
RUN npm ci --omit=dev --ignore-scripts

FROM node:24-bookworm-slim
ENV NODE_ENV=production PYRA_DEPLOYMENT_FILE=/app/contracts/deployments/46630.json
WORKDIR /app/backend
COPY --from=deps /app/backend/node_modules ./node_modules
COPY backend/package.json backend/tsconfig.json ./
COPY backend/src ./src
COPY backend/scripts ./scripts
COPY backend/migrations ./migrations
COPY contracts/deployments/46630.json /app/contracts/deployments/46630.json
RUN mkdir -p /backups && chown node:node /backups
USER node
EXPOSE 8787
CMD ["node", "--import", "tsx", "src/server.ts"]
