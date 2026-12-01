# Context is template/ or platform/. Full Next runtime supports the Eco custom server.
FROM node:22-alpine AS builder
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
ENV NEXT_TELEMETRY_DISABLED=1 DATABASE_URL=postgresql://build:build@localhost/build
RUN npx prisma generate && npm run build

FROM node:22-alpine AS runner
WORKDIR /app
ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1
# CLI dependencies are retained for one-shot migrations/provisioning using this
# exact release image. They consume disk, not a process per restaurant.
COPY --from=builder --chown=1000:1000 /app /app
USER 1000:1000
EXPOSE 3000
CMD ["node", "runtime/eco-server.cjs"]
