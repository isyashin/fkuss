# Сборка шаблона сайта ресторана (multi-stage, standalone)

FROM node:22-alpine AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci

FROM node:22-alpine AS migrator
# Образ для применения миграций: prisma migrate deploy.
# Запуск: docker run --rm --network template_default -e DATABASE_URL=... <image>
# Также содержит seed.ts: seed серверный, без SSH-туннелей —
# docker run --rm --network template_default --env-file <site>/.env \
#   -v <site>/content:/content -e CONTENT_DIR=/content <image> \
#   node_modules/.bin/tsx scripts/seed.ts
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY package.json ./
COPY prisma ./prisma
COPY prisma.config.ts ./
COPY tsconfig.json ./
COPY src/lib/db.ts src/lib/admin-users.ts src/lib/admin-password.ts src/lib/content-schema.ts src/lib/content-readiness.ts src/lib/pwa-icons.ts ./src/lib/
COPY src/lib/tenancy.ts ./src/lib/
COPY runtime ./runtime
COPY scripts/bootstrap-admin.ts scripts/seed.ts scripts/validate-content.ts scripts/backfill-pwa-icons.ts ./scripts/
COPY scripts/lib/validate.ts ./scripts/lib/
ENV DATABASE_URL=postgresql://build:build@localhost:5432/build
RUN npx prisma generate
CMD ["npx", "prisma", "migrate", "deploy"]

FROM node:22-alpine AS builder
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY . .
ENV NEXT_TELEMETRY_DISABLED=1
ENV NEXT_OUTPUT_STANDALONE=1
# DATABASE_URL нужен prisma.config.ts на шаге generate (подключение не требуется)
ENV DATABASE_URL=postgresql://build:build@localhost:5432/build
RUN npx prisma generate && npm run build

FROM node:22-alpine AS runner
WORKDIR /app
ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1

RUN addgroup -S app && adduser -S app -G app

COPY --from=builder /app/.next/standalone ./
# Трассировка standalone копирует sharp без libvips (соседние .so/.dll рядом с .node),
# require("sharp") падает с ERR_DLOPEN_FAILED → upload 500. Берём платформенные
# пакеты целиком из builder-а (npm ci там шёл под ту же alpine).
COPY --from=builder /app/node_modules/@img ./node_modules/@img
COPY --from=builder /app/.next/static ./.next/static
COPY --from=builder /app/public ./public
# standalone копируется с владельцем root, а процесс — app: runtime-кэш .next недоступен
RUN mkdir -p /app/.next/cache && chown -R app:app /app/.next
# content/ не запечён в образ — монтируется volume-ом при запуске сайта
VOLUME ["/app/content"]

USER app
EXPOSE 3000
ENV PORT=3000 HOSTNAME=0.0.0.0

CMD ["node", "server.js"]
