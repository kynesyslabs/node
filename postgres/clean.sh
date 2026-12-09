#!/usr/bin/env bash
# Stops this folder's database and deletes its data (data_<port>/), then starts
# it empty. The node does not create the schema at boot: run
# `bun run migration:run` from the node checkout afterwards (./run -c true does both).
set -euo pipefail
source "$(dirname "$0")/port.sh"
docker compose -f docker-compose.yml down
# The database container owns the data files, so they are removed from inside
# a throwaway container of the same image: no sudo needed.
if ! rm -rf "data_${PG_PORT}" 2>/dev/null; then
    image="$(docker compose -f docker-compose.yml config --images | head -1)"
    docker run --rm -v "$PWD:/w" --entrypoint rm "$image" -rf "/w/data_${PG_PORT}"
fi
./start.sh
