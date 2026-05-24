FROM node:20-alpine AS builder
WORKDIR /app

COPY package.json package-lock.json tsconfig.base.json ./
COPY packages/shared/package.json ./packages/shared/
COPY services/order-service/package.json ./services/order-service/
RUN npm ci --ignore-scripts

COPY packages/shared/ ./packages/shared/
COPY services/order-service/ ./services/order-service/
RUN npm run build -w @queuing/shared
RUN npx prisma generate --schema=services/order-service/prisma/schema.prisma
RUN npm run build -w @queuing/order-service

FROM node:20-alpine AS runner
WORKDIR /app

COPY --from=builder --chown=node:node /app/node_modules ./node_modules
COPY --from=builder --chown=node:node /app/packages/shared/dist ./packages/shared/dist
COPY --from=builder --chown=node:node /app/packages/shared/package.json ./packages/shared/package.json
COPY --from=builder --chown=node:node /app/services/order-service/dist ./services/order-service/dist
COPY --from=builder --chown=node:node /app/services/order-service/package.json ./services/order-service/package.json
COPY --from=builder --chown=node:node /app/services/order-service/src/generated ./services/order-service/dist/generated
COPY --from=builder --chown=node:node /app/services/order-service/prisma ./services/order-service/prisma

ARG GIT_SHA=unknown
ENV GIT_SHA=$GIT_SHA
USER node
EXPOSE 3000

CMD ["sh", "-c", "npx prisma migrate deploy --schema=/app/services/order-service/prisma/schema.prisma && node /app/services/order-service/dist/index.js"]
