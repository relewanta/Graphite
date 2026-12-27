# Graphite

## Настройка

Скопируйте `.env.example` в `.env` на сервере и заполните значения для этапа 2.

| Переменная | Значение |
|---|---|
| `DATABASE_URL` | Для PostgreSQL из Compose оставьте значение из примера. |
| `MINIAPP_URL` | `https://my.kalitka.stream`. Этот адрес используют Caddy и кнопка бота. |
| `TELEGRAM_BOT_TOKEN` | Токен бота из Telegram `@BotFather`. |
| `REMNAWAVE_BASE_URL` | `https://dash.kalitka.stream` без суффикса `/api`. |
| `REMNAWAVE_API_TOKEN` | Токен тестовой панели из **Remnawave Settings → API Tokens** с правами создания пользователя и поиска по имени. |
| `REMNAWAVE_MAIN_SQUAD_UUID` | UUID основного сквада из раздела **Internal Squads** тестовой панели. |

Настройте DNS `my.kalitka.stream` на сервер Graphite и откройте входящие TCP-порты 80 и 443. Caddy автоматически выдаёт и обновляет сертификат, перенаправляет HTTP на HTTPS, отдаёт сборку miniapp и проксирует `/api/` в NestJS. Данные сертификатов сохраняются в томе Compose.

## Запуск

Из корня репозитория выполните `docker compose up --build`. Перед стартом API и воркера Compose применяет миграции. Запускайте один экземпляр бота на токен, чтобы он один получал обновления Telegram.

| Сервис | Адрес |
|---|---|
| Проверка API и базы | `http://localhost:3000/health` |
| Miniapp | `https://my.kalitka.stream` |
| Админка | `http://localhost:5174` |

Для остановки используйте `docker compose down`. Данные PostgreSQL сохраняются в именованном томе.

## Проверки

Проверки используют базу Compose и подменяют Remnawave. Команды с `--env-file .env.example` используют локальные настройки без токенов. Тесты триала применяют миграции в отдельной временной схеме PostgreSQL.

```sh
docker compose --env-file .env.example build api
docker compose --env-file .env.example up -d --wait db
docker compose --env-file .env.example run --rm --no-deps api pnpm typecheck
docker compose --env-file .env.example run --rm --no-deps api pnpm lint
docker compose --env-file .env.example run --rm --no-deps api pnpm test
docker compose --env-file .env.example run --rm --no-deps api pnpm db:validate
```

GitHub Actions выполняет проверки на каждый push со своей базой.

## Миграции

Для создания новой миграции запустите локальный PostgreSQL, пересоберите образ и выполните команду из корня репозитория, подставив имя вместо `migration_name`. Монтирование сохраняет сгенерированный SQL в рабочем дереве.

```sh
docker compose --env-file .env.example run --rm --no-deps --user "$(id -u):$(id -g)" \
  -v "$PWD/apps/api/prisma:/workspace/apps/api/prisma" \
  api pnpm db:migrate:dev --name migration_name
```

Для отдельного применения сохранённых миграций пересоберите образ и выполните `docker compose run --rm migrate`.

## Ручная приёмка

1. Проверьте, что `http://my.kalitka.stream` перенаправляет на HTTPS, а Telegram открывает miniapp без предупреждения о сертификате.
2. Отправьте боту `/start` в личном чате, откройте miniapp кнопкой и нажмите «Получить пробный доступ».
3. Скопируйте выданную ссылку, импортируйте её в VPN-клиент и подключитесь. В тестовой панели проверьте основной сквад, срок 72 часа, безлимитный трафик и лимит 3 устройства.
4. Откройте miniapp повторно с того же Telegram-аккаунта. Проверьте, что отображается прежняя ссылка и в панели остался один пользователь.

[ТЗ](docs/SPEC.md) · [Архитектура и этапы](docs/PLAN.md)
