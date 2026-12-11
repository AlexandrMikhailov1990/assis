# «Хвост Рядом» — самостоятельное приложение (только оно, без сервиса рассылок)
FROM node:22-bookworm-slim AS deps
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ \
    && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --fund=false && npm cache clean --force

FROM node:22-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production \
    PORT=3000 \
    TAIL_DB_PATH=/data/tail.db \
    TAIL_SECURE_COOKIE=1

COPY --from=deps /app/node_modules ./node_modules
COPY package.json ./
COPY src ./src
# Интерфейс: только то, что нужно браузеру. Список поимённый (а не COPY . .),
# чтобы в образ не попали scripts/, data/ и .env, — но именно из-за этого
# admin.html/admin.js однажды «потерялись»: панель владельца открывала
# index.html вместо себя. Новый файл интерфейса — сразу добавьте сюда.
COPY index.html styles.css data.js data-ru.js data-regions.js osm-shared.js map.js api.js app.js sw.js manifest.webmanifest ./
# admin.html + admin.js — панель владельца (/admin.html), отдельная страница
COPY admin.html admin.js ./
COPY assets ./assets
# модули интерфейса (аккаунт, друзья, поиск, пуши) подключаются как обычные script
COPY js ./js

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s \
  CMD node -e "fetch('http://127.0.0.1:'+process.env.PORT+'/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

# /data монтируется хостингом после сборки, поэтому права выставляем
# в entrypoint (см. docker-entrypoint.sh), а не здесь.
RUN mkdir -p /data && chown -R node:node /data
COPY docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh
RUN chmod +x /usr/local/bin/docker-entrypoint.sh

EXPOSE 3000
ENTRYPOINT ["/usr/local/bin/docker-entrypoint.sh"]
