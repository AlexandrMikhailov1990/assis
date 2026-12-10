#!/bin/sh
# Amvera (и любой другой хостинг) монтирует постоянное хранилище в /data уже
# после сборки образа — права, выставленные в Dockerfile, на примонтированный
# каталог не переносятся. Поэтому каталог готовим здесь и запускаем сервис
# от непривилегированного пользователя node, если есть чем сбросить права.
set -e

if [ "$(id -u)" = "0" ]; then
  mkdir -p /data
  chown -R node:node /data 2>/dev/null || true
  if command -v setpriv >/dev/null 2>&1; then
    exec setpriv --reuid=node --regid=node --init-groups node src/server.js
  fi
fi

exec node src/server.js
