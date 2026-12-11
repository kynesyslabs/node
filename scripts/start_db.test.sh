#!/usr/bin/env bash
# Stub-based test of scripts/start_db, the standalone database launcher.
#
# It runs in a throwaway directory holding a copy of postgres/ and a
# postgres_<port>/ folder left by an older launcher: a compose file that
# publishes the database on every interface with the shared default
# password. docker, lsof, nc and sleep are stubs (no Docker, no Postgres);
# the launcher's final wait loop is cut by a timeout.
#
# Checks:
#   - the folder's compose file is the template's before compose runs
#   - compose runs on that file, from that folder
#   - the folder gets this install's password (.env, 48 hex, mode 600),
#     and the running database is given it
#   - no message prints a malformed expansion or the old default password
#
# Usage:
#   scripts/start_db.test.sh
#   SCRIPTS_DIR=/path/to/old/scripts scripts/start_db.test.sh
# Exit status is the number of failed checks (0 = all passed).

set -u

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SRC="${SCRIPTS_DIR:-$HERE}"
REPO="$(cd "$HERE/.." && pwd)"
ROOT="$(mktemp -d)"
trap 'rm -rf "$ROOT"' EXIT

FAIL=0
check() {
    if eval "$2"; then
        echo "ok - $1"
    else
        echo "FAIL - $1"
        FAIL=$((FAIL + 1))
    fi
}

BIN="$ROOT/bin"
W="$ROOT/work"
ST="$ROOT/state"
mkdir -p "$BIN" "$W" "$ST"

# docker: records each call with the folder it ran in, and the compose file
# as compose saw it when it started the database
cat >"$BIN/docker" <<'STUB'
#!/usr/bin/env bash
echo "$(basename "$PWD"): $*" >>"$STUB_ST/docker.log"
if [[ "$*" == *"compose"*" up -d"* ]]; then cp docker-compose.yml "$STUB_ST/compose-at-up.yml"; fi
exit 0
STUB
# lsof: the port is free; nc: the database answers; sleep: short, so the
# launcher's final wait loop idles until the timeout cuts it
printf '#!/usr/bin/env bash\nexit 1\n' >"$BIN/lsof"
printf '#!/usr/bin/env bash\nexit 0\n' >"$BIN/nc"
printf '#!/usr/bin/env bash\nexec /bin/sleep 0.05\n' >"$BIN/sleep"
chmod +x "$BIN"/*

cp -r "$REPO/postgres" "$W/postgres"
mkdir -p "$W/postgres_5332"
cat >"$W/postgres_5332/docker-compose.yml" <<'OLD'
services:
    db:
        container_name: postgres_${PG_PORT}
        image: postgres:16-alpine
        environment:
            POSTGRES_USER: demosuser
            POSTGRES_PASSWORD: demospassword
        ports:
            - "${PG_PORT}:5432"
OLD

(cd "$W" && STUB_ST="$ST" PATH="$BIN:$PATH" timeout 5 bash "$SRC/start_db" >"$ST/out.log" 2>&1)

check "the folder's compose file is the template's when compose starts the database" \
    'cmp -s "$ST/compose-at-up.yml" "$REPO/postgres/docker-compose.yml"'
check "compose runs from the folder on its own compose file" \
    'grep -q "^postgres_5332: compose -f docker-compose.yml up -d" "$ST/docker.log"'
check "the folder holds this install's password" \
    'grep -q "^PG_PASSWORD=[0-9a-f]\{48\}$" "$W/postgres_5332/.env"'
check "the password file is readable by its owner only" \
    '[[ "$(stat -c %a "$W/postgres_5332/.env" 2>/dev/null)" == 600 ]]'
check "the running database is given that password" \
    'grep -q "ALTER USER demosuser WITH PASSWORD '"'"'$(sed -n "s/^PG_PASSWORD=//p" "$W/postgres_5332/.env")'"'"'" "$ST/docker.log"'
check "no message shows a malformed expansion" \
    '! grep -qE "por\\$|po\\$\\{|Por\\$|bad substitution" "$ST/out.log"'
check "no message names the old default password" \
    '! grep -q demospassword "$ST/out.log"'

[[ $FAIL -eq 0 ]] || { echo "--- start_db output"; cat "$ST/out.log"; echo "--- docker calls"; cat "$ST/docker.log" 2>/dev/null; }
exit "$FAIL"
