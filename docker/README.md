# Локальный запуск в контейнерах

`docker-compose.yml` описывает PostgreSQL, SeaweedFS, backend с GPU и frontend.
Имена существующих томов сохраняются. Исходники backend не меняются.
Модель монтируется отдельно, только для чтения; записи и секреты не попадают в образ.

## Где находится модель

`../models/GigaAM-v4` в Compose — папка на хосте относительно каталога `docker`.
Bind mount делает её доступной в запущенном backend по пути
`/opt/support-asr/models/GigaAM-v4`. Это подключение к контейнеру, не добавление
в образ и не скачивание из интернета. Backend читает веса и загружает их в GPU.
`read_only: true` запрещает контейнеру изменять файлы модели.
`create_host_path: false` не позволяет незаметно создать пустую папку вместо весов.

При переносе на другой сервер нужно перенести и образ, и папку модели.
Замена образа не заменяет веса. Модель и зависимости приложения должны быть
совместимы; при смене весов нужна отдельная проверка распознавания.

## Подготовка в Ubuntu WSL

Останови запущенные вручную FastAPI и frontend через Ctrl+C. Это освободит GPU
от старого экземпляра модели и порт 5173.

```bash
cd /mnt/d/PROJECTS/support-asr/docker
docker compose config --quiet
```

Команда проверяет Compose и наличие env-файлов, но не соединения или правильность
паролей. Не публикуй вывод обычного `docker compose config`: он содержит секреты.

## Настройки сервисов

| Сервис | Runtime env-файл | Переменные |
| --- | --- | --- |
| postgres | `db.env` | `POSTGRES_DB`, `POSTGRES_USER`, `POSTGRES_PASSWORD` |
| seaweedfs | `seaweedfs.env` | `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `S3_BUCKET` |
| backend | `backend.env` | `POSTGRES_*`, `S3_*` из `app/core/config.py` |
| frontend | `frontend.env` | `BACKEND_URL=http://backend:8000` |

Соответствия между сервисами:

| Backend | Соответствующая настройка сервиса |
| --- | --- |
| `POSTGRES_USER` | `POSTGRES_USER` |
| `POSTGRES_PASSWORD` | `POSTGRES_PASSWORD` |
| `POSTGRES_DB` | `POSTGRES_DB` |
| `POSTGRES_HOST`, `POSTGRES_PORT` | `postgres`, `5432` (только для backend) |
| `S3_ACCESS_KEY` | `AWS_ACCESS_KEY_ID` |
| `S3_SECRET_KEY` | `AWS_SECRET_ACCESS_KEY` |
| `S3_BUCKET` | `S3_BUCKET` |
| `S3_ENDPOINT_URL` | `http://seaweedfs:8333` |

Для клиента S3 задай `S3_REGION=us-east-1`. Backend использует внутренние адреса
Docker, а клиент на компьютере — опубликованные адреса localhost.
При подключении Python S3-клиента ему потребуются endpoint, ключи, region и
path-style addressing: bucket указывается в пути, не как поддомен seaweedfs.
Сам S3-клиент приложения пока не реализован.

Пароль PostgreSQL из env применяется при первой инициализации пустого тома.
Изменение `db.env` не меняет пароль существующей роли. Проверять нужно доступ
к уже работающей БД. Ротация S3-ключей и переименование bucket также выполняются
отдельно от редактирования конфигурации; не заменяй существующие ключи шаблонами.

Compose больше не использует старый `docker/.env`: все сервисы имеют `env_file`,
подстановок из него в YAML нет. `$$` в healthcheck означает переменные внутри
контейнера PostgreSQL. В `DatabaseSettings` осталось `env_file=".env"` как
дополнительный источник при локальном запуске Python; в контейнере достаточно
переменных окружения, физический `.env` туда не копируется.
После проверки действующих реквизитов старый `docker/.env` можно удалить.
Без проверки паролей старые данные могут оказаться единственной рабочей копией
реквизитов. Env-файлы не включаются в Git и Docker-образы.

## Порты и интерфейсы

| Сервис / интерфейс | В Docker-сети | Сейчас с компьютера |
| --- | --- | --- |
| PostgreSQL | `postgres:5432` | `127.0.0.1:5432` |
| SeaweedFS S3 API | `http://seaweedfs:8333` | `http://localhost:8333` |
| Backend API | `http://backend:8000` | Порт не опубликован |
| Frontend | `http://frontend:5173` | `http://localhost:5173` |
| SeaweedFS Admin UI (mini 4.57) | `http://seaweedfs:12535` | Порт не опубликован |

`EXPOSE` в Dockerfile и `expose` в Compose не публикуют порт на компьютере.
Публикацию задаёт `ports`. Привязка к `127.0.0.1` открывает доступ только локально,
не для других компьютеров сети. Ниже — необязательные ручные изменения Compose.

### Swagger backend

Добавь в сервис `backend`:

```yaml
ports:
  - "127.0.0.1:8000:8000"
```

После `docker compose up -d backend` документация будет на
http://localhost:8000/docs, OpenAPI — http://localhost:8000/openapi.json.
Предварительно останови старый локальный Uvicorn, если он занимает порт 8000.
Фронту эта публикация не требуется: прокси обращается к backend внутри Docker.

### PostgreSQL через DBeaver

Создай подключение PostgreSQL: host `127.0.0.1`, port `5432`, database и username
из действующих `POSTGRES_DB` и `POSTGRES_USER`; пароль — реальный пароль роли.
Сервис `postgres` с компьютера не используется как имя хоста: это Docker DNS.
Дополнительный веб-интерфейс БД не нужен. Таблицы приложения появятся после миграций.

### SeaweedFS: S3 и Admin UI

`8333` — S3 API, он не является веб-панелью. В mini выбранной версии Admin UI
использует порт `12535`. Для локального доступа добавь в `ports` сервиса seaweedfs:

```yaml
- "127.0.0.1:12535:12535"
```

В `seaweedfs.env` задай отдельные реквизиты панели:

```dotenv
WEED_ADMIN_USER=admin
WEED_ADMIN_PASSWORD=replace_with_a_separate_admin_password
```

После `docker compose up -d seaweedfs` открой http://localhost:12535.
Панель и ключи S3 — разные реквизиты. Порт панели пока не добавлен в Compose.
Настройки выбранной версии: https://github.com/seaweedfs/seaweedfs/blob/4.57/weed/command/mini.go

Для внешнего S3-клиента (на компьютере): endpoint `http://localhost:8333`,
region `us-east-1`, access key / secret key из `seaweedfs.env`, path-style
addressing и bucket с именем `S3_BUCKET`. Это локальное хранилище, не AWS.
Не передавай ключи администратора S3 в браузерный frontend.

## Сборка и запуск

```bash
docker compose build backend frontend
docker compose up -d
docker compose ps
docker compose logs --tail=50 backend frontend
```

Первой сборке нужен интернет. Образ backend будет большим из-за CUDA/PyTorch;
BuildKit также сохраняет кэш зависимостей. Node.js ставится только в образ frontend.
Запуск использует локальные веса и не устанавливает зависимости через uv.
Фактический запуск модели без сети внутри контейнера ещё нужно проверить.

Открой http://localhost:5173. Backend доступен frontend по внутренней Docker-сети,
его порт на хост не публикуется. Имя проекта и тома PostgreSQL/SeaweedFS сохраняются.
Проверка backend подтверждает открытие порта после lifespan, но не работу БД/S3.

Если backend не стартует:

```bash
docker compose run --rm --no-deps backend python -c "import torch; print(torch.__version__); print(torch.cuda.is_available())"
```

Доступ GPU из WSL сам по себе не подтверждает доступ GPU из Docker.
На Linux-сервере для него требуется NVIDIA Container Toolkit; на рабочем Windows
используется поддержка NVIDIA GPU в Docker Desktop WSL2.

## Проверка существующей БД

```bash
docker compose exec postgres sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "SELECT current_database(), current_user;"'
```

Это проверка самой БД. В приложении `db/session.py`, ORM-модели, миграции и
S3-клиент пока не реализованы. Текущий HTTP-сценарий использует временное аудио и
отдаёт TXT; загрузка в S3 и сохранение результатов в БД появятся отдельным этапом.

## Остановка и данные

```bash
docker compose stop
```

Тома сохраняются при остановке. Не используй `down -v`: он удаляет данные томов.
Наличие томов не заменяет резервные копии PostgreSQL и объектов S3.

Для закрытого контура заранее собираются и проверяются образы. Они переносятся
через `docker save`/`docker load`, веса и runtime env-файлы передаются отдельно.
Не рассчитывай на скачивание образов или зависимостей внутри закрытого сервера.
