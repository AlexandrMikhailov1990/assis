#!/bin/sh
# Amvera (и любой другой хостинг) монтирует постоянное хранилище в /data уже
# после сборки образа — права, выставленные в Dockerfile, на примонтированный
# каталог не переносятся. Поэтому каталог готовим здесь и запускаем сервис
# от непривилегированного пользователя node, если есть чем сбросить права.
set -e

# Без TAIL_DB_PATH база уедет внутрь контейнера и пропадёт при перезапуске.
# Для Amvera правильный путь — /data/tail.db (постоянное хранилище).
if [ -z "$TAIL_DB_PATH" ]; then
  echo "⚠️  TAIL_DB_PATH не задан: база будет в $(pwd)/data и пропадёт при перезапуске." >&2
  echo "    Задайте переменную TAIL_DB_PATH=/data/tail.db в настройках проекта." >&2
fi

if [ "$(id -u)" = "0" ]; then
  mkdir -p /data
  chown -R node:node /data 2>/dev/null || true
  if command -v setpriv >/dev/null 2>&1; then
    exec setpriv --reuid=node --regid=node --init-groups node src/server.js
  fi
fi

exec node src/server.js
