#!/usr/bin/env bash
# Starts this folder's database (data in data_<port>/) and waits until it accepts connections.
set -euo pipefail
source "$(dirname "$0")/port.sh"
source ./password.sh
mkdir -p "data_${PG_PORT}"
docker compose -f docker-compose.yml up -d
for _ in $(seq 1 60); do
    if docker exec "postgres_${PG_PORT}" pg_isready -h 127.0.0.1 -U demosuser -d demos >/dev/null 2>&1; then
        set_pg_password
        echo "PostgreSQL is ready on 127.0.0.1:${PG_PORT} (password in $(pwd)/.env)"
        exit 0
    fi
    sleep 1
done
echo "error: postgres_${PG_PORT} did not become ready within 60 s" >&2
exit 1
