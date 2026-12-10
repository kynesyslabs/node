# Sourced from this folder (after port.sh) by start.sh and by ./run: the
# database password of this install, made once and kept in .env (mode 600),
# which docker compose reads from the folder it runs in. Sets PG_DB_PASSWORD.
PG_PASSWORD_KEY=PG_PASSWORD
if ! grep -q "^${PG_PASSWORD_KEY}=[0-9a-f]\{48\}\$" .env 2>/dev/null; then
    (
        umask 077
        printf 'PG_PASSWORD=%s\n' "$(od -An -N24 -tx1 /dev/urandom | tr -d ' \n')" >.env
    ) || {
        echo "error: could not write $(pwd)/.env with the database password" >&2
        return 1 2>/dev/null || exit 1
    }
fi
# An .env written earlier keeps its own mode; the password in it must not be readable by others
chmod 600 .env || {
    echo "error: could not restrict $(pwd)/.env to its owner" >&2
    return 1 2>/dev/null || exit 1
}
PG_DB_PASSWORD="$(sed -n 's/^PG_PASSWORD=//p' .env)"

# The password applies when the cluster is created; one made before this
# install had a password of its own gets it here. Run once the server is up;
# docker exec reaches it over the local socket, which needs no password.
set_pg_password() {
    # Bounded, as the launcher's other probes: a hung server must not stall it
    docker exec -e PGCONNECT_TIMEOUT=10 "postgres_${PG_PORT}" timeout 30 \
        psql -q -U demosuser -d demos \
        -c "ALTER USER demosuser WITH PASSWORD '${PG_DB_PASSWORD}'" >/dev/null
}
