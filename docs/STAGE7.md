# Этап 7. Бэкапы, мониторинг и запуск

## Находки ревью безопасности и доступа

1. **Высокий, если используется Compose по умолчанию.** API, воркер, бот и миграции подключаются одной ролью `graphite`. `POSTGRES_USER` официального образа создаёт эту роль суперпользователем. Уязвимость в приложении или утечка его строки подключения в такой конфигурации затрагивает весь кластер. Место — `compose.yaml`, `x-database-env` и сервис `db`.
2. **Средний.** В общем образе нет `USER`, а Compose не переопределяет пользователя API, воркера и бота. Процессы работают с root внутри контейнера. Место — `Dockerfile`, этап `workspace`.
3. **Средний, доступ после оплаты.** При первой покупке без триала обработка подтверждения основной подписки обновляет существующий `WhiteAccess`. Запись создаётся при триале или покупке пакета. Если записи ещё нет, белая ссылка после первой покупки не появляется. Место — `apps/api/src/panel/white-access.ts`, `confirmSubscription`. Это нужно проверить до запуска при включённых белых списках.
4. **Средний, доступность.** До этапа 7 Compose не ограничивал размер Docker-журналов. Рост журналов мог исчерпать диск при штатном драйвере Docker. Ротация входит в запрошенные эксплуатационные изменения.
5. **Аудит зависимостей.** `pnpm audit --prod` нашёл 5 серьёзных и 6 средних уведомлений. В `@remnawave/backend-contract` используется `zod` 4.4.3. Серьёзное уведомление касается обработки слишком больших коллекций. Пакеты `deepmerge-ts`, `effect`, `mysql2`, `@hono/node-server` и `valibot` пришли из дерева инструментов Prisma. Graphite использует PostgreSQL и NestJS. Достижимость уязвимых путей в штатном запуске не подтверждена. [Zod](https://github.com/advisories/GHSA-mrhx-c7xc-m3w5) · [DeepmergeTS](https://github.com/advisories/GHSA-ggr8-5vv4-36mx) · [Effect](https://github.com/advisories/GHSA-7589-6fvf-x4pw) · [MySQL2](https://github.com/advisories/GHSA-f763-mv98-7rv9) · [Hono](https://github.com/advisories/GHSA-jpvv-r467-5p4w) · [Valibot](https://github.com/advisories/GHSA-5qjj-4xww-7phc)

## Поведение этапа

- В 00:00, 06:00, 12:00 и 18:00 UTC таймер снимает полный логический бэкап базы `graphite` из Compose-сервиса `db`. После простоя `Persistent=true` запускает один пропущенный прогон. Блокировка исключает параллельные запуски. Клиент PostgreSQL 17 передаёт custom-архив потоком в `age`. Незашифрованный файл на сервере не создаётся.
- В личный чат `BILLING_ADMIN_TELEGRAM_ID` отправляется один зашифрованный файл до 45 МиБ включительно. Успех фиксируется после ответа `sendDocument`. При временной ошибке тот же файл отправляется до трёх раз с паузами от 60 и 300 секунд с учётом `retry_after`. Если Telegram просит ждать больше 10 минут, запуск завершается ошибкой. При потерянном ответе у повторно доставленного файла будет то же имя.
- Файл больше 45 МиБ остаётся в закрытом каталоге хоста, запуск считается неудачным, и монитор запускается сразу. На один открытый инцидент приходит одно уведомление. Для остальных сбоев уведомление приходит через 7 часов от времени последнего доставленного снимка либо от включения монитора до первой доставки. Свежая подтверждённая доставка закрывает инцидент. Неподтверждённая доставка и новый незавершённый прогон его не закрывают.
- Монитор проверяет завершение циклов рабочего процесса каждые 60 секунд. Порог отсутствия отметки — 5 минут, порог просроченной готовой задачи — 10 минут. Для основного и белого доступа также сигнализирует после пяти неудачных попыток. Для Remnawave открывает инцидент после трёх сбоев проверки API и закрывает после двух успешных проверок. Временные ошибки Telegram повторяются через 5, 15 и 60 минут с учётом `retry_after`. Уведомления о подтверждённой оплате используют имеющийся ключ по заказу и отдельный отправитель. Проверка задержки выдачи срабатывает после 10 минут. Пакеты, ожидающие продления, исключены до появления активного доступа.
- `/api/health` на домене miniapp возвращает состояние API и PostgreSQL. Внешний монитор и heartbeat отложены. Локальный отправитель зависит от хоста, Docker и доступности Telegram. Контейнеры используют Docker `local` с лимитами 10 МиБ на файл и пять файлов на контейнер.

## 1. Создать ключ вне сервера

**Android.** Установите [Termux](https://github.com/termux/termux-app#installation) из официального источника и откройте его терминал. `pkg install age` ставит [официальный пакет Termux](https://raw.githubusercontent.com/termux/termux-packages/master/packages/age/build.sh). Команды ниже выполняются в домашнем каталоге Termux.

```sh
pkg install age
cd ~
umask 077
age-keygen -o graphite-backup.agekey
age-keygen -y graphite-backup.agekey
```

Сохраните файл закрытого ключа `graphite-backup.agekey` в защищённом вложении или записи менеджера паролей и отдельно на зашифрованном офлайн-носителе. Проверьте извлечение из обеих копий. На сервер переносится только строка `age1…` из последней команды. Для закрытого ключа используйте локальное хранилище приложения, избегая общих «Загрузок», чатов и онлайн-генераторов.

**iPhone или неудобно сохранить две копии с телефона.** Возьмите доверенный личный компьютер с зашифрованным диском. Установите [официальный age](https://github.com/FiloSottile/age#installation), отключите сеть на время генерации и выполните последние три команды из блока в отдельном локальном каталоге. Такой вариант упрощает сохранение ключа и проверку офлайн-копии средствами компьютера.

## 2. Поставить на сервер

1. Откройте личный чат с ботом и нажмите `/start`. Проверьте, что `BILLING_ADMIN_TELEGRAM_ID` указывает на ваш личный Telegram ID. Для прямого `pg_dump` этой конфигурации база приложения должна находиться по адресу `db:5432/graphite` внутри Compose.
2. Обновите рабочую копию до проверенного коммита, пересоберите сервисы и установите `age` из пакетов вашей ОС. Команды для Debian и Ubuntu.

   ```sh
   cd /opt/Graphite
   git pull --ff-only
   sudo apt-get update
   sudo apt-get install age
   docker compose up -d --build
   docker compose ps
   ```

3. Создайте файл получателей `age` и вставьте туда одну публичную строку `age1…`. Установите оба таймера. Если проект лежит вне `/opt/Graphite`, замените пути в `WorkingDirectory` и `ExecStart` двух сервисов перед `daemon-reload`.

   ```sh
   sudo install -d -m 0755 /etc/graphite-stage7
   sudoedit /etc/graphite-stage7/recipient
   sudo install -m 0644 ops/systemd/graphite-{backup,monitor}.{service,timer} /etc/systemd/system/
   sudo systemctl daemon-reload
   sudo systemctl enable --now graphite-monitor.timer graphite-backup.timer
   sudo systemctl list-timers 'graphite-*'
   ```

4. Запустите первый бэкап вручную и убедитесь, что получили документ в личном чате.

   ```sh
   sudo systemctl start graphite-backup.service
   sudo journalctl -u graphite-backup.service -u graphite-monitor.service -n 50 --no-pager
   curl -fsS https://my.kalitka.stream/api/health
   ```

   Замените домен в команде, если у вас другой `MINIAPP_URL`. Ожидается `{"status":"ok"}`. При выключенной базе маршрут отдаёт `503`. Успешная отправка записывается в `/var/lib/graphite-stage7/backup.receipt`. Архивы хранятся в этом же закрытом каталоге. Следите за свободным местом через `df -h /var/lib/graphite-stage7` и размером каталога через `sudo du -sh /var/lib/graphite-stage7`. Четыре файла по 45 МиБ занимают до 180 МиБ в сутки. Архивы сверх лимита Telegram увеличивают расход диска.

   Проверьте политику Docker для работающего контейнера командой:

   ```sh
   docker inspect --format '{{json .HostConfig.LogConfig}}' "$(docker compose ps -q api)"
   docker compose logs --tail 10 api
   ```

## 3. Проверить восстановление

28 декабря 2026 UTC восстановление проверено на изолированной PostgreSQL 17 с миграциями Graphite и тестовой записью. После шифрования файл передавался через подмену Telegram. В восстановленной базе найдены все девять миграций и контрольная запись. Caddy вернул `200` при работающей базе и `503` после её остановки. На сервере повторите проверку с документом, скачанным из личного чата.

На доверенной машине скачайте архив из Telegram. Для расшифровки используйте ключ, извлечённый из внешнего хранилища. Запустите изолированную PostgreSQL 17 в памяти. Для большого архива сначала убедитесь, что машине хватает памяти для полного восстановления.

```sh
docker run -d --rm --name graphite-restore-check --network none \
  --tmpfs /var/lib/postgresql/data \
  -e POSTGRES_USER=graphite -e POSTGRES_DB=graphite \
  -e POSTGRES_HOST_AUTH_METHOD=trust postgres:17-alpine
timeout 60s bash -c 'until docker exec graphite-restore-check pg_isready -h 127.0.0.1 -U graphite -d graphite; do sleep 1; done'
```

В Bash укажите фактические имена файлов и выполните восстановление. `--single-transaction` откатит весь импорт при ошибке.

```sh
set -o pipefail
age --decrypt -i ./graphite-backup.agekey ./graphite-ДАТА.dump.age |
  docker exec -i graphite-restore-check pg_restore --single-transaction --no-owner --no-privileges -U graphite -d graphite

docker exec graphite-restore-check psql -v ON_ERROR_STOP=1 -U graphite -d graphite \
  -c 'SELECT migration_name, finished_at FROM _prisma_migrations ORDER BY started_at;' \
  -c 'SELECT (SELECT count(*) FROM users) AS users, (SELECT count(*) FROM orders) AS orders, (SELECT count(*) FROM payments) AS payments, (SELECT count(*) FROM subscriptions) AS subscriptions;'
```

Сверьте миграции и несколько контрольных записей с ожидаемыми данными на момент снимка. В копии репозитория соответствующей версии соберите образ и запустите только API в сети восстановленной базы. Биллинг, Remnawave, воркеры и polling бота в этом прогоне выключены.

```sh
docker build --target workspace -t graphite-restore-api:local .
docker run -d --rm --name graphite-restore-api --network container:graphite-restore-check \
  -e DATABASE_URL=postgresql://graphite@127.0.0.1:5432/graphite \
  -e TELEGRAM_BOT_TOKEN=restore-fixture -e MINIAPP_URL=https://restore.example.test \
  -e REMNAWAVE_MAIN_SQUAD_UUID=56e53ade-2182-46cf-a3af-5b1887d7e276 \
  graphite-restore-api:local node apps/api/dist/main.js
docker exec graphite-restore-api node -e 'fetch("http://127.0.0.1:3000/health").then(async (r) => { if (!r.ok) process.exitCode = 1; console.log(await r.text()); })'
```

Ожидается `{"status":"ok"}`. Запишите дату проверки, имя архива, время снимка и длительность восстановления. После записи результата остановите временные контейнеры `docker stop graphite-restore-api graphite-restore-check`.

При аварии отдельно восстановите рабочую конфигурацию и эксплуатационные секреты из хранилища, включая ключ TOTP, токены и пароль PostgreSQL. Сверьте платежи и изменения панели после даты снимка перед запуском фоновых процессов. Согласуйте с владельцем перенос восстановленной базы в эксплуатацию после сверки.

## 4. Чек-лист открытия продаж

1. Подтвердить учебное восстановление из Telegram, размер текущего архива и доставку аварийного сообщения в личный чат. Просмотреть список находок и отдельно согласовать блокирующие исправления.
2. Утвердить цены в копейках. По ТЗ `PLAN_PRICE_KOPECKS=19900`, `DEVICE_PRICE_KOPECKS=4900`, `WHITE_TRAFFIC_10_GB_PRICE_KOPECKS=1000`, `WHITE_TRAFFIC_50_GB_PRICE_KOPECKS=5000`, `WHITE_TRAFFIC_100_GB_PRICE_KOPECKS=10000`. Сверить боевые адрес и токен Remnawave, UUID обоих сквадов, домены и TLS, настройки бота и админку с TOTP. В Platega сверить кассу, СБП, окно идемпотентности и `/api/billing/platega/callback`.
3. Перед переключением сверить тестовые записи, открытые счета и возможные поздние callback по тестовой Platega. Составить список решений по сохранению или будущей очистке тестовых данных и подтвердить его у владельца. Текущие базы, тома и данные остаются на месте до отдельного решения.
4. После отдельного разрешения на боевую проверку провести одну контролируемую покупку с аккаунта владельца. Сверить цену, callback, однократное применение оплаты, основной и белый доступ. При сбое закрыть создание новых счетов, сохранив боевую БД и обработку уже начатых платежей. Для временной паузы на Caddy вернуть `503` на `POST /api/miniapp/renewal`, `POST /api/miniapp/devices/purchase`, `POST /api/miniapp/white-traffic/package` и `POST /api/miniapp/orders/*/replace`. Оставить биллинг включённым для callback и сверок.
