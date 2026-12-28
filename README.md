# Graphite

## Настройка

Скопируйте `.env.example` в `.env` на сервере и заполните настройки тестового окружения.

| Переменная | Значение |
|---|---|
| `POSTGRES_PASSWORD` | Обязательный пароль PostgreSQL. Сгенерируйте командой `openssl rand -hex 24`, чтобы в пароле не было специальных символов для URL. |
| `DATABASE_URL` | Необязательное переопределение. Для базы из Compose удалите прежнее значение без пароля. Compose соберёт URL из `POSTGRES_PASSWORD`. |
| `MINIAPP_URL` | `https://my.kalitka.stream`. Этот адрес используют Caddy и кнопка бота. |
| `TELEGRAM_BOT_TOKEN` | Токен бота из Telegram `@BotFather`. |
| `REMNAWAVE_BASE_URL` | `https://dash.kalitka.stream` без суффикса `/api`. |
| `REMNAWAVE_API_TOKEN` | Токен тестовой панели из **Remnawave Settings → API Tokens** с правами создания, обновления, отключения и поиска пользователя по имени. |
| `REMNAWAVE_MAIN_SQUAD_UUID` | UUID основного сквада из раздела **Internal Squads** тестовой панели. |
| `REMNAWAVE_WHITE_SQUAD_UUID` | UUID отдельного белого сквада. Пустое значение выключает белый доступ. |
| `WHITE_TRAFFIC_PACKAGE_BYTES` | `10737418240` для тестового пакета 10 ГБ. |
| `WHITE_TRAFFIC_PACKAGE_PRICE_KOPECKS` | `100` для тестовой цены 1 ₽. |
| `DEVICE_PRICE_KOPECKS` | Цена одного дополнительного устройства за 30 дней. Тестовое значение — `100`. |
| `BILLING_ENABLED` | `true` для покупки пакетов и подписки через тестовую Platega. Остальные настройки Platega описаны в [этапе 3](docs/STAGE3.md). |

Настройте DNS `my.kalitka.stream` на сервер Graphite и откройте входящие TCP-порты 80 и 443. Caddy автоматически выдаёт и обновляет сертификат, перенаправляет HTTP на HTTPS, отдаёт сборку miniapp и проксирует `/api/` в NestJS. Данные сертификатов сохраняются в томе Compose.

Если том `postgres-data` уже был инициализирован с `trust`, новая переменная сама не изменит пароль роли и правила доступа. Одноразовый тестовый том можно пересоздать после проверки, что его данные не нужны. Чтобы сохранить данные, задайте роли `graphite` тот же пароль через `\password graphite` в psql, замените сетевое правило `trust` в `pg_hba.conf` на `scram-sha-256` и перечитайте конфигурацию PostgreSQL.

## Запуск

Из корня репозитория выполните `docker compose up --build -d`. Перед стартом API и воркера Compose применяет миграции. Запускайте один экземпляр бота на токен, чтобы он один получал обновления Telegram.

| Сервис | Адрес |
|---|---|
| Проверка API и базы | `http://localhost:3000/health` |
| Miniapp | `https://my.kalitka.stream` |
| Админка | `https://admin.kalitka.stream` |

Настройка входа, аккаунта и ручные проверки админки описаны в [этапе 6](docs/STAGE6.md).

Для остановки используйте `docker compose down`. Данные PostgreSQL сохраняются в именованном томе.

## Проверки

Проверки используют отдельный проект Compose `graphite-checks` и подменяют Remnawave. Один раз создайте локальный файл с паролем командой `(umask 077; set -C; printf 'POSTGRES_PASSWORD=%s\n' "$(openssl rand -hex 24)" > .env.local)`. Используйте этот же файл при следующих запусках. Тесты триала применяют миграции в отдельной временной схеме PostgreSQL.

```sh
docker compose --env-file .env.local -p graphite-checks build api
docker compose --env-file .env.local -p graphite-checks up -d --wait db
docker compose --env-file .env.local -p graphite-checks run --rm --no-deps api pnpm typecheck
docker compose --env-file .env.local -p graphite-checks run --rm --no-deps api pnpm lint
docker compose --env-file .env.local -p graphite-checks run --rm --no-deps api pnpm test
docker compose --env-file .env.local -p graphite-checks run --rm --no-deps api pnpm db:validate
```

GitHub Actions выполняет проверки на каждый push со своей базой.

## Миграции

Для создания новой миграции запустите локальный PostgreSQL, пересоберите образ и выполните команду из корня репозитория, подставив имя вместо `migration_name`. Монтирование сохраняет сгенерированный SQL в рабочем дереве.

```sh
docker compose --env-file .env.local -p graphite-checks run --rm --no-deps --user "$(id -u):$(id -g)" \
  -v "$PWD/apps/api/prisma:/workspace/apps/api/prisma" \
  api pnpm db:migrate:dev --name migration_name
```

Для отдельного применения сохранённых миграций пересоберите образ и выполните `docker compose run --rm migrate`.

## Ручная приёмка

1. Проверьте, что `http://my.kalitka.stream` перенаправляет на HTTPS, а Telegram открывает miniapp без предупреждения о сертификате.
2. Отправьте боту `/start` в личном чате, откройте miniapp кнопкой и нажмите «Получить пробный доступ».
3. Скопируйте выданную ссылку, импортируйте её в VPN-клиент и подключитесь. В тестовой панели проверьте основной сквад, срок 72 часа, безлимитный трафик и лимит 3 устройства.
4. Скопируйте отдельную ссылку белых списков. У белого пользователя проверьте только белый сквад, тот же срок, лимит 1073741824 байт, `NO_RESET` и лимит 3 устройства. При повторном открытии ссылки должны совпасть с первоначальными.
5. Передайте трафик через белую ссылку. Снова откройте miniapp после обновления счётчика в панели и истечения 30-секундного кэша. Проверьте строку остатка. Если тестовую панель отключить для API, после истечения кэша остальной экран продолжит работать без этой строки.
6. Проверьте отключение белой ссылки при исчерпании квоты. Купите пакет 10 ГБ за 1 ₽ через тестовую Platega. Лимит в панели должен увеличиться на 10737418240 байт один раз, белое подключение должно восстановиться, а накопленный расход сохраниться.
7. После окончания основной подписки проверьте, что создание счёта пакета недоступно и белая ссылка не подключается. Продлите подписку и проверьте прежнюю ссылку и остаток. На отдельной тестовой подписке дождитесь порогов за 3 дня и за 1 день, проверьте сообщения бота и перенос напоминаний после продления.

[ТЗ](docs/SPEC.md) · [Архитектура и этапы](docs/PLAN.md)
