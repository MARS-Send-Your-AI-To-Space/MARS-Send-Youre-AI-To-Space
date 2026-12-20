#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
export TEST_JWT="$(openssl rand -hex 32)"
export COMPOSE_PROJECT_NAME=mars-sync-$$
trap 'docker compose down -v' EXIT
docker compose up -d
curl -fsS --retry 12 --retry-delay 1 --retry-all-errors http://127.0.0.1:19426/health >/dev/null
docker compose exec -T db psql -v ON_ERROR_STOP=1 -U postgres < sessions.sql
docker compose exec -T db psql -v ON_ERROR_STOP=1 -U postgres < sessions.test.sql
MARS_TEST_CLOUD=1 bun test ../test/cloud.test.ts
