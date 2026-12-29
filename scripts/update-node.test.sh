#!/usr/bin/env bash
# Stub-based test of scripts/update-node (no Docker, no network). Each case gets
# a real git clone behind its remote by one commit; docker and curl are stubs
# that read the state of the pretend host from $ST.
#
# Usage: scripts/update-node.test.sh
# Exit status is the number of failed checks (0 = all passed).

set -u
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
FAIL=0
N=0
KEY=0xaa11
export GIT_CONFIG_GLOBAL=/dev/null GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@t GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@t
export UPDATE_POLL_S=0 UPDATE_SAFE_TRIES=3 UPDATE_START_TRIES=3 UPDATE_JITTER_S=0 UPDATE_MIN_DISK_GB=0

mkdir -p "$TMP/bin"
cat >"$TMP/bin/docker" <<'EOF'
#!/usr/bin/env bash
echo "docker $*" >>"$ST/calls"
case "$1" in
ps) cat "$ST/names" ;;
tag) [[ "$2" == demos-node:rollback* ]] && cp "$ST/img_rollback" "$ST/img_local" || cp "$ST/img_running" "$ST/img_rollback" ;;
logs) echo log ;;
exec)
    case "$*" in
    */publickey) cat "$ST/publickey"; exit ;;
    */peerlist) cat "$ST/peerlist"; exit ;;
    esac
    if [[ "$*" == *curl* ]]; then
        [[ -e "$ST/broken" && "$(cat "$ST/img_running")" == new ]] && echo '{"ready":false}' || echo '{"ready":true}'
        exit
    fi
    q="$(cat)"
    case "$q" in
    *"max(n)"*) cat "$ST/signatures" ;;
    *json_array_elements*) echo "$q" >"$ST/peer_query"; cat "$ST/peers" ;;
    *EXISTS*) cat "$ST/key" ;;
    *"max(number)"*) echo 100 ;;
    *"SELECT count"*) cat "$ST/signed" ;;
    esac ;;
inspect)
    case "$3" in
    *working_dir*) cat "$ST/dir" ;;
    *Config.Image*) cat "$ST/image_name" ;;
    *Running*) cat "$ST/is_running" ;;
    *Env*) printf 'RPC_PORT=54550\nGIT_COMMIT=%s\n' "$(cat "$ST/commit")" ;;
    *.Image*) echo sha256:old ;;
    esac ;;
esac
EOF
cat >"$TMP/bin/curl" <<'EOF'
#!/usr/bin/env bash
for u; do :; done
grep -qxF "${u%/health}" "$ST/dead" && exit 7
echo '{"ready":true}'
EOF
chmod +x "$TMP/bin/"*

setup() {
    N=$((N + 1)); ST="$TMP/$N"; export ST
    mkdir -p "$ST/origin/scripts"
    cp "$HERE/update-node" "$ST/origin/scripts/"
    # Stands in for ./run --docker: records the call, moves the images like compose would.
    cat >"$ST/origin/run" <<'EOF'
#!/usr/bin/env bash
echo "run $*" >>"$ST/calls"
case " $* " in
*" build "*) [[ -e "$ST/hang_up" ]] && kill -HUP "$PPID"; [[ -e "$ST/build_fails" ]] && exit 1; echo new >"$ST/img_local" ;;
*migration:show*) cat "$ST/migrations" ;;
*" -d "*) cp "$ST/img_local" "$ST/img_running" ;;
esac
EOF
    chmod +x "$ST/origin/run"
    echo logs >"$ST/origin/.gitignore"
    git -C "$ST/origin" init -q -b mainbeta
    git -C "$ST/origin" add -A && git -C "$ST/origin" commit -qm one
    git clone -q "$ST/origin" "$ST/node"
    git -C "$ST/node" rev-parse HEAD >"$ST/commit"
    echo two >"$ST/origin/new" && git -C "$ST/origin" add -A && git -C "$ST/origin" commit -qm two
    NEW="$(git -C "$ST/origin" rev-parse HEAD)"; OLD="$(cat "$ST/commit")"
    (cd "$ST/node" && pwd -P) >"$ST/dir"
    echo demos-node_54550 >"$ST/names"; echo demos-node:local >"$ST/image_name"
    echo old >"$ST/img_running"; echo old >"$ST/img_local"
    echo "10|10" >"$ST/signatures"; echo "$KEY" >"$ST/key"; echo 2 >"$ST/signed"
    printf 'validators:\nhttps://p1:1\nhttps://p2:1\nhttps://p3:1\n' >"$ST/peers"
    echo "\"$KEY\"" >"$ST/publickey"; echo "[{\"note\":\"it's\"}]" >"$ST/peerlist"; echo true >"$ST/is_running"
    : >"$ST/dead"; echo "[X] 1 First" >"$ST/migrations"; : >"$ST/calls"
}
update() { OUT="$(PATH="$TMP/bin:$PATH" "$(cat "$ST/dir")/scripts/update-node" "$@" 2>&1)"; RC=$?; }
check() { # name, condition...
    local name="$1"; shift
    if "$@"; then echo "ok   $name"; else echo "FAIL $name (exit $RC)"; sed 's/^/     /' <<<"$OUT"; FAIL=$((FAIL + 1)); fi
}
state() { [[ "$RC" == "$1" && "$(cat "$ST/img_running")" == "$2" && "$(cat "$ST/img_local")" == "$3" ]]; }
says() { grep -qF -- "$1" <<<"$OUT"; }
called() { grep -qF -- "$1" "$ST/calls"; }
not() { ! "$@"; }
at() { [[ "$(git -C "$ST/node" rev-parse HEAD)" == "$1" ]]; }

setup; update
check "updates and finds the instance by itself" state 0 new new
check "  restarts with the port of the running node" called "run --docker --port 54550 -d"
check "  is on the new commit" at "$NEW"
check "  says it signs" says "signs blocks"

setup; : >"$ST/hang_up"; update
check "finishes when the SSH session drops" state 0 new new

setup; update --port 54550 --no-tlsn
check "hands other flags to the launcher" called "run --docker --port 54550 --no-tlsn -d"

setup; git -C "$ST/origin" rev-parse HEAD >"$ST/commit"; update
check "does nothing when up to date" state 0 old old
check "  no restart" not called " -d"

setup; : >"$ST/build_fails"; update
check "a failed build leaves the old version" state 1 old old

setup; echo "[ ] 2 Second" >>"$ST/migrations"; update
check "a pending migration stops before the restart" state 1 old old
check "  and is named" says "[ ] 2 Second"

setup; echo "cannot connect" >"$ST/migrations"; update
check "unreadable migrations stop before the restart" state 1 old old

setup; echo "10|7" >"$ST/signatures"; update
check "waits while blocks are at the quorum" state 1 old old
setup; echo "10|8" >"$ST/signatures"; update
check "one signature above the quorum is enough" state 0 new new

setup; echo https://p1:1 >"$ST/dead"; update
check "one other validator down is fine" state 0 new new
setup; printf 'https://p1:1\nhttps://p2:1\n' >"$ST/dead"; update
check "two others down: waits" state 1 old old
check "  and says why" says "2 other validators are down"
check "  leaves itself out" grep -qF "address <> '$KEY'" "$ST/peer_query"
check "  quotes the peer list" grep -qF "it''s" "$ST/peer_query"
setup; printf 'validators:\nmissing-0x1\nmissing-0x2\n' >"$ST/peers"; printf 'missing-0x1\nmissing-0x2\n' >"$ST/dead"; update
check "validators missing from the peer list count as down" state 1 old old
setup; : >"$ST/peers"; update
check "unreadable validators stop before the restart" state 1 old old
setup; : >"$ST/peerlist"; update
check "a node that does not answer stops before the restart" state 1 old old
setup; echo false >"$ST/is_running"; : >"$ST/peerlist"; : >"$ST/signatures"; update
check "a stopped node is updated without waiting" state 0 new new
setup; printf 'https://p1:1\nhttps://p2:1\n' >"$ST/dead"; update --now
check "--now skips the check" state 0 new new
setup; : >"$ST/signatures"; update
check "an unreadable database stops before the restart" state 1 old old

setup; : >"$ST/broken"; update
check "a version that is not ready is rolled back" state 3 old old
check "  with the files" at "$OLD"
rm "$ST/broken"; update
check "  and the next update works" state 0 new new
setup; echo 0 >"$ST/signed"; update
check "a version that does not sign is rolled back" state 3 old old
setup; echo none >"$ST/key"; echo 0 >"$ST/signed"; update
check "a node without a seat needs only its health" state 0 new new
check "  and says so" says "no validator seat"
setup; : >"$ST/key"; update
check "an unreadable seat is not taken for no seat" state 3 old old

setup; echo x >>"$ST/node/run"; update
check "refuses files changed by hand" state 1 old old
check "  before building" not called "build"
setup; echo ghcr.io/kynesyslabs/node:v1 >"$ST/image_name"; update
check "refuses a released image" state 1 old old
setup; NODE_DIR="$(cat "$ST/dir")"; echo /elsewhere >"$ST/dir"
OUT="$(PATH="$TMP/bin:$PATH" "$NODE_DIR/scripts/update-node" 2>&1)"; RC=$?
check "refuses a node started from another folder" state 1 old old
setup; printf 'demos-node_1\ndemos-node_2\n' >"$ST/names"; update
check "asks for --port with several nodes" state 2 old old
setup; update --reset
check "refuses --reset" state 2 old old

echo "$FAIL failed"
exit "$FAIL"
