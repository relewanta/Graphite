# Graphite

## Запуск

Из корня репозитория выполните `docker compose up --build`. Node.js 24 и pnpm установятся в контейнере.

| Сервис | Адрес |
|---|---|
| Проверка API и базы | `http://localhost:3000/health` |
| Miniapp | `http://localhost:5173` |
| Админка | `http://localhost:5174` |

Compose по умолчанию использует локальный PostgreSQL внутри своей сети. Для переопределения `DATABASE_URL` можно скопировать `.env.example` в `.env` и указать свой URL. Для остановки используйте `docker compose down`. Данные PostgreSQL сохраняются в именованном томе.

## Проверки

Если код изменился, сначала пересоберите образ командой `docker compose build api`.

```sh
docker compose run --rm api pnpm typecheck
docker compose run --rm api pnpm lint
docker compose run --rm api pnpm test
docker compose run --rm api pnpm db:validate
```

Для тестов Compose поднимает локальный PostgreSQL. GitHub Actions выполняет проверки на каждый push со своей базой.

## Миграции

Первая миграция появится на этапе 2. Для создания миграции в локальной базе выполните команду из корня репозитория, подставив её имя вместо `migration_name`. Монтирование сохраняет сгенерированный SQL в рабочем дереве.

```sh
docker compose run --rm --user "$(id -u):$(id -g)" \
  -v "$PWD/apps/api/prisma:/workspace/apps/api/prisma" \
  api pnpm db:migrate:dev --name migration_name
```

Для применения сохранённых миграций пересоберите образ и выполните `docker compose run --rm api pnpm db:migrate:deploy`.

[ТЗ](docs/SPEC.md) · [Архитектура и этапы](docs/PLAN.md)
