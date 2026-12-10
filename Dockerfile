# --- Сборка зависимостей (нужны инструменты для нативного модуля better-sqlite3) ---
FROM node:22-bookworm-slim AS deps
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ \
    && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

# --- Итоговый образ ---
FROM node:22-bookworm-slim
WORKDIR /app
# NODE_ENV=production включает Secure-cookie: за HTTPS-прокси Amvera это правильно,
# но для локального docker run по http её нужно отключить — см. docs/DEPLOY.md.
ENV NODE_ENV=production \
    PORT=3000 \
    DB_PATH=/data/mailer.db \
    TAIL_DB_PATH=/data/tail.db \
    TAIL_SECURE_COOKIE=1

COPY --from=deps /app/node_modules ./node_modules
COPY package.json ./
COPY src ./src
COPY public ./public
COPY tail ./tail

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s \
  CMD node -e "fetch('http://127.0.0.1:'+process.env.PORT+'/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

# /data монтируется хостингом после сборки, поэтому права выставляем
# в entrypoint (см. docker-entrypoint.sh), а не здесь.
RUN mkdir -p /data && chown -R node:node /data
COPY docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh
RUN chmod +x /usr/local/bin/docker-entrypoint.sh

EXPOSE 3000

# Контейнер стартует от root только чтобы забрать права на примонтированный
# /data и тут же сбросить их на пользователя node (setpriv).
ENTRYPOINT ["/usr/local/bin/docker-entrypoint.sh"]
