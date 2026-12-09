# Sourced by start.sh, stop.sh and clean.sh. ./run copies this folder to
# postgres_<port>/ and starts the database there with PG_PORT set; run by hand,
# the port comes from that folder name.
cd "$(dirname "${BASH_SOURCE[0]}")" || exit 1
if [[ -z "${PG_PORT:-}" ]]; then
    PG_PORT="$(basename "$PWD" | sed -n 's/^postgres_\([0-9][0-9]*\)$/\1/p')"
fi
if [[ -z "$PG_PORT" ]]; then
    echo "error: PG_PORT is not set and $(basename "$PWD") is not a postgres_<port> folder" >&2
    exit 1
fi
export PG_PORT
