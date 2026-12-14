#!/usr/bin/env bash
# Stops this folder's database; the data in data_<port>/ is kept.
set -euo pipefail
source "$(dirname "$0")/port.sh"
docker compose -f docker-compose.yml down
