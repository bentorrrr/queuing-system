FROM node:20-alpine AS builder
WORKDIR /app

COPY package.json package-lock.json tsconfig.base.json ./
COPY packages/shared/package.json ./packages/shared/
COPY services/notification-service/package.json ./services/notification-service/
RUN npm ci --ignore-scripts

COPY packages/shared/ ./packages/shared/
COPY services/notification-service/ ./services/notification-service/
RUN npm run build -w @queuing/shared
RUN npm run build -w @queuing/notification-service

FROM node:20-alpine AS runner
WORKDIR /app

COPY --from=builder --chown=node:node /app/node_modules ./node_modules
COPY --from=builder --chown=node:node /app/packages/shared/dist ./packages/shared/dist
COPY --from=builder --chown=node:node /app/packages/shared/package.json ./packages/shared/package.json
COPY --from=builder --chown=node:node /app/services/notification-service/dist ./services/notification-service/dist
COPY --from=builder --chown=node:node /app/services/notification-service/package.json ./services/notification-service/package.json

ARG GIT_SHA=unknown
ENV GIT_SHA=$GIT_SHA
USER node
EXPOSE 3003

CMD ["node", "/app/services/notification-service/dist/index.js"]
