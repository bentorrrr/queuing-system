FROM node:20-alpine AS builder
WORKDIR /app

COPY package.json package-lock.json tsconfig.base.json ./
COPY packages/shared/package.json ./packages/shared/
COPY services/payment-service/package.json ./services/payment-service/
RUN npm ci --ignore-scripts

COPY packages/shared/ ./packages/shared/
COPY services/payment-service/ ./services/payment-service/
RUN npm run build -w @queuing/shared
RUN npx prisma generate --schema=services/payment-service/prisma/schema.prisma
RUN npm run build -w @queuing/payment-service

FROM node:20-alpine AS runner
WORKDIR /app

COPY --from=builder --chown=node:node /app/node_modules ./node_modules
COPY --from=builder --chown=node:node /app/packages/shared/dist ./packages/shared/dist
COPY --from=builder --chown=node:node /app/packages/shared/package.json ./packages/shared/package.json
COPY --from=builder --chown=node:node /app/services/payment-service/dist ./services/payment-service/dist
COPY --from=builder --chown=node:node /app/services/payment-service/package.json ./services/payment-service/package.json
COPY --from=builder --chown=node:node /app/services/payment-service/src/generated ./services/payment-service/dist/generated
COPY --from=builder --chown=node:node /app/services/payment-service/prisma ./services/payment-service/prisma

ARG GIT_SHA=unknown
ENV GIT_SHA=$GIT_SHA
USER node
EXPOSE 3001

CMD ["sh", "-c", "npx prisma migrate deploy --schema=/app/services/payment-service/prisma/schema.prisma && node /app/services/payment-service/dist/index.js"]
