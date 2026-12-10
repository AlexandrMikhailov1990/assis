# «Хвост Рядом» — самостоятельное приложение

Эта папка — **отдельный проект**. У него свой сервер, свои зависимости и свой
Dockerfile: можно развернуть на отдельный домен, не трогая сервис рассылок в
корне репозитория. И наоборот: сервис рассылок работает и без этой папки
(только без `/tail/` и `/api/tail`).

## Что внутри

| Файл | Зачем |
| --- | --- |
| `index.html`, `styles.css`, `app.js`, `api.js`, `data.js`, `map.js`, `sw.js`, `manifest.webmanifest`, `assets/` | интерфейс PWA |
| `src/server.js` | Express-сервер: статика + API |
| `src/api.js` | REST: аккаунты, «кто рядом», переписка, права субъекта ПДн |
| `src/db.js` | SQLite (`TAIL_DB_PATH`), каталог 0700, файл 0600 |
| `src/auth.js` | scrypt-хеши, сессии в HttpOnly-cookie |
| `package.json`, `package-lock.json` | только нужные зависимости (без nodemailer и рассылок) |
| `Dockerfile`, `docker-entrypoint.sh` | образ для Amvera/VPS, данные в `/data` |
| `amvera.yaml` | конфиг Amvera: порт 3000, постоянное хранилище `/data` |
| `scripts/test-api.js` | 66 интеграционных проверок на своём сервере |

## Локальный запуск

```bash
cd tail
npm install
npm start            # http://localhost:3000
npm test             # 66 проверок API
```

База по умолчанию — `tail/data/tail.db`. Демо-режим (данные в браузере) включается
сам, если `/api/me` не отвечает — например, когда открыт только статический файл.

## Деплой отдельным проектом на Amvera

1. **Создать проект** → «Приложение» → регион **Moscow-1** → тариф «Пробный».
2. Загрузить **содержимое этой папки** в корень проекта (`Dockerfile`,
   `amvera.yaml`, `package.json`, `src/`, `assets/` и файлы интерфейса).
   Папку `data/` и `node_modules/` не загружать.
3. «Конфигурация» → окружение `docker`, инструмент `docker`, Dockerfile `Dockerfile`.
4. **Переменные**:

```
NODE_ENV=production
PORT=3000
TAIL_DB_PATH=/data/tail.db
TAIL_SECURE_COOKIE=1
TRUST_PROXY_HOPS=1
TAIL_CONSENT_VERSION=2026-12-10
```

5. «Домены» → создать доменное имя Amvera → включить.

Приложение откроется в корне домена (`https://...amvera.io/`), API — по `/api/*`.

## Как это связано с общим сервером

`src/server.js` в корне репозитория подключает **тот же** `tail/src/api.js`,
поэтому поведение API в обоих режимах одинаковое. Отличия только в путях:

| | Общий сервер (корень репозитория) | Отдельное приложение (`tail/`) |
| --- | --- | --- |
| Интерфейс | `/tail/` | `/` |
| API | `/api/tail/*` | `/api/*` (и `/api/tail/*` для совместимости) |
| Cookie сессии | `Path=/api/tail` | `Path=/` |

Клиент (`tail/api.js`) определяет режим по адресу страницы: если открыт `/tail/...`
— обращается к `/api/tail`, иначе к `/api`.

## Проверки после деплоя

```bash
node scripts/test-tail-api.js                   # локально, из корня репозитория
node tail/scripts/test-api.js                   # локально, из папки tail/
```

CI (`.github/workflows/tail-images.yml`) прогоняет те же тесты и собирает образ
при каждом изменении в `tail/`.
