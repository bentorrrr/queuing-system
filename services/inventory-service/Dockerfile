FROM node:20-alpine AS builder
WORKDIR /app

COPY package.json package-lock.json tsconfig.base.json ./
COPY packages/shared/package.json ./packages/shared/
COPY services/inventory-service/package.json ./services/inventory-service/
RUN npm ci --ignore-scripts

COPY packages/shared/ ./packages/shared/
COPY services/inventory-service/ ./services/inventory-service/
RUN npm run build -w @queuing/shared
RUN npx prisma generate --schema=services/inventory-service/prisma/schema.prisma
RUN npm run build -w @queuing/inventory-service

FROM node:20-alpine AS runner
WORKDIR /app

COPY --from=builder --chown=node:node /app/node_modules ./node_modules
COPY --from=builder --chown=node:node /app/packages/shared/dist ./packages/shared/dist
COPY --from=builder --chown=node:node /app/packages/shared/package.json ./packages/shared/package.json
COPY --from=builder --chown=node:node /app/services/inventory-service/dist ./services/inventory-service/dist
COPY --from=builder --chown=node:node /app/services/inventory-service/package.json ./services/inventory-service/package.json
COPY --from=builder --chown=node:node /app/services/inventory-service/src/generated ./services/inventory-service/dist/generated
COPY --from=builder --chown=node:node /app/services/inventory-service/prisma ./services/inventory-service/prisma

ARG GIT_SHA=unknown
ENV GIT_SHA=$GIT_SHA
USER node
EXPOSE 3002

CMD ["sh", "-c", "npx prisma migrate deploy --schema=/app/services/inventory-service/prisma/schema.prisma && node /app/services/inventory-service/dist/index.js"]
