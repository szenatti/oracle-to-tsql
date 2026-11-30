#!/usr/bin/env bash
# Compile converted T-SQL in a disposable SQL Server container (macOS, Linux, WSL, Git Bash).
# Windows PowerShell twin: compile-test.ps1. Rules: ../references/target-platforms.md#compile-test
#
# Usage:
#   compile-test.sh --image IMAGE --compat LEVEL [--collation NAME] [--rcsi]
#                   [--out-dir DIR] [--database NAME] [--timeout SECONDS] [--keep] FILE...
#
# FILE paths are relative to --out-dir (default tsql-output) and run in the order given.
# The container publishes no ports; sqlcmd runs inside it. It is removed at the end unless --keep.
# Exit codes: 0 all files compiled, 1 a file failed, 2 Docker or container problem, 3 usage error.

IMAGE=""
COMPAT=""
COLLATION="SQL_Latin1_General_CP1_CI_AS"
RCSI=0
OUT_DIR="tsql-output"
DB="MigrationCompileTest"
TIMEOUT=300
KEEP=0
FILES=()

usage() {
    sed -n '5,7p' "$0" >&2
    [ -n "${1:-}" ] && echo "Error: $1" >&2
    exit 3
}

while [ $# -gt 0 ]; do
    case "$1" in
        --image) IMAGE="${2:-}"; shift 2 ;;
        --compat) COMPAT="${2:-}"; shift 2 ;;
        --collation) COLLATION="${2:-}"; shift 2 ;;
        --rcsi) RCSI=1; shift ;;
        --out-dir) OUT_DIR="${2:-}"; shift 2 ;;
        --database) DB="${2:-}"; shift 2 ;;
        --timeout) TIMEOUT="${2:-}"; shift 2 ;;
        --keep) KEEP=1; shift ;;
        -h|--help) usage ;;
        --) shift; while [ $# -gt 0 ]; do FILES+=("$1"); shift; done ;;
        -*) usage "unknown option $1" ;;
        *) FILES+=("$1"); shift ;;
    esac
done

[ -n "$IMAGE" ] || usage "--image is required"
case "$COMPAT" in 100|110|120|130|140|150|160|170) ;; *) usage "--compat must be 100-170 in steps of 10" ;; esac
printf '%s' "$COLLATION" | grep -Eq '^[A-Za-z0-9_]+$' || usage "--collation must be a collation name"
printf '%s' "$DB" | grep -Eq '^[A-Za-z0-9_]+$' || usage "--database must contain only letters, digits and _"
printf '%s' "$TIMEOUT" | grep -Eq '^[0-9]+$' || usage "--timeout must be a number of seconds"
[ ${#FILES[@]} -gt 0 ] || usage "give at least one file"
[ -d "$OUT_DIR" ] || usage "output folder not found: $OUT_DIR"
for f in "${FILES[@]}"; do
    [ -f "$OUT_DIR/$f" ] || usage "file not found: $OUT_DIR/$f"
done

fail() { echo "ERROR: $2" >&2; exit "$1"; }

command -v docker >/dev/null 2>&1 || fail 2 "Docker CLI not found. Install Docker Desktop, or record 'not compiled: Docker not available' in the report."
docker info >/dev/null 2>&1 || fail 2 "Docker isn't running. Start Docker Desktop and try again."

NAME="o2t-compile-$(date +%s)-$$"
PW="Ot9_$(od -An -N12 -tx1 /dev/urandom | tr -d ' \n')"

cleanup() {
    if [ "$KEEP" = 1 ]; then
        echo "Container kept: $NAME (remove it with: docker rm -f $NAME)"
    else
        docker rm -f "$NAME" >/dev/null 2>&1
    fi
}
trap cleanup EXIT
trap 'exit 130' INT TERM

echo "Starting $IMAGE as $NAME ..."
# SQL Server images are amd64 only; Apple silicon runs them under emulation, which Microsoft doesn't support
docker run -d --platform linux/amd64 --name "$NAME" \
    -e ACCEPT_EULA=Y -e MSSQL_SA_PASSWORD="$PW" -e SQLCMDPASSWORD="$PW" \
    "$IMAGE" >/dev/null || fail 2 "Couldn't start $IMAGE. Check the image name and your network."

SQLCMD=""
TRUST=""
for candidate in /opt/mssql-tools18/bin/sqlcmd /opt/mssql-tools/bin/sqlcmd; do
    if docker exec "$NAME" test -x "$candidate" 2>/dev/null; then
        SQLCMD="$candidate"
        case "$candidate" in *tools18*) TRUST="-C" ;; esac
        break
    fi
done
[ -n "$SQLCMD" ] || fail 2 "No sqlcmd found in $IMAGE."

q() { docker exec "$NAME" "$SQLCMD" -S localhost -U sa $TRUST -b -h -1 -W "$@"; }

echo "Waiting for SQL Server (up to ${TIMEOUT}s) ..."
START=$(date +%s)
until q -Q "SET NOCOUNT ON; SELECT 1" >/dev/null 2>&1; do
    if [ "$(docker inspect -f '{{.State.Running}}' "$NAME" 2>/dev/null)" != "true" ]; then
        docker logs --tail 30 "$NAME" >&2
        fail 2 "The container stopped. See the log above."
    fi
    if [ $(( $(date +%s) - START )) -ge "$TIMEOUT" ]; then
        docker logs --tail 30 "$NAME" >&2
        fail 2 "SQL Server wasn't ready after ${TIMEOUT}s."
    fi
    sleep 3
done

SERVER=$(q -Q "SET NOCOUNT ON; SELECT CONCAT(CAST(SERVERPROPERTY('ProductVersion') AS NVARCHAR(128)), ' ', CAST(SERVERPROPERTY('ProductLevel') AS NVARCHAR(128)), ' ', CAST(SERVERPROPERTY('ProductUpdateLevel') AS NVARCHAR(128)), ' ', CAST(SERVERPROPERTY('Edition') AS NVARCHAR(128)))" | tr -s ' ')

q -Q "CREATE DATABASE [$DB] COLLATE $COLLATION; ALTER DATABASE [$DB] SET COMPATIBILITY_LEVEL = $COMPAT;" \
    || fail 2 "Couldn't create the test database with collation $COLLATION and compatibility level $COMPAT. The image may not support that level."
if [ "$RCSI" = 1 ]; then
    q -Q "ALTER DATABASE [$DB] SET READ_COMMITTED_SNAPSHOT ON;" || fail 2 "Couldn't turn on READ_COMMITTED_SNAPSHOT."
fi

docker cp "$OUT_DIR" "$NAME:/tmp/tsql" >/dev/null || fail 2 "Couldn't copy $OUT_DIR into the container."

RESULT=PASS
STATUS=()
for f in "${FILES[@]}"; do
    if [ "$RESULT" = FAIL ]; then
        STATUS+=("SKIP  $f")
        continue
    fi
    echo
    echo "=== $f"
    docker exec -w /tmp/tsql "$NAME" "$SQLCMD" -S localhost -U sa $TRUST -d "$DB" \
        -b -I -f 65001 -v OutDir=/tmp/tsql -i "/tmp/tsql/$f"
    rc=$?
    if [ $rc -eq 0 ]; then
        STATUS+=("PASS  $f")
    else
        STATUS+=("FAIL  $f (sqlcmd exit code $rc)")
        RESULT=FAIL
    fi
done

echo
echo "==== Compile test summary"
echo "Result:    $RESULT"
echo "Image:     $IMAGE"
echo "Server:    $SERVER"
echo "Database:  $DB, compatibility level $COMPAT, collation $COLLATION, READ_COMMITTED_SNAPSHOT $([ "$RCSI" = 1 ] && echo ON || echo OFF)"
echo "Files:"
for s in "${STATUS[@]}"; do echo "  $s"; done
echo
echo "Object counts (schema | type | count):"
q -d "$DB" -Q "$(cat <<'SQL'
SET NOCOUNT ON;
SELECT CONCAT(s.name COLLATE DATABASE_DEFAULT, ' | ', o.type_desc COLLATE DATABASE_DEFAULT, ' | ', COUNT(*))
FROM sys.objects AS o JOIN sys.schemas AS s ON s.schema_id = o.schema_id
WHERE o.is_ms_shipped = 0
GROUP BY s.name, o.type_desc
UNION ALL
SELECT CONCAT(s.name COLLATE DATABASE_DEFAULT, ' | INDEX (not PK or UNIQUE constraint) | ', COUNT(*))
FROM sys.indexes AS i JOIN sys.objects AS o ON o.object_id = i.object_id JOIN sys.schemas AS s ON s.schema_id = o.schema_id
WHERE o.is_ms_shipped = 0 AND i.name IS NOT NULL AND i.is_primary_key = 0 AND i.is_unique_constraint = 0
GROUP BY s.name
ORDER BY 1;
SQL
)" | sed 's/^/  /'
echo
echo "Unresolved references (compiled through deferred name resolution, but the object doesn't exist):"
q -d "$DB" -Q "$(cat <<'SQL'
SET NOCOUNT ON;
SELECT CONCAT(OBJECT_SCHEMA_NAME(d.referencing_id) COLLATE DATABASE_DEFAULT, '.', OBJECT_NAME(d.referencing_id) COLLATE DATABASE_DEFAULT, ' -> ',
              COALESCE(d.referenced_server_name COLLATE DATABASE_DEFAULT + '.', ''), COALESCE(d.referenced_database_name COLLATE DATABASE_DEFAULT + '.', ''),
              COALESCE(d.referenced_schema_name COLLATE DATABASE_DEFAULT + '.', ''), d.referenced_entity_name COLLATE DATABASE_DEFAULT)
FROM sys.sql_expression_dependencies AS d
WHERE d.referenced_id IS NULL AND d.is_ambiguous = 0 AND d.referenced_class = 1
  AND d.referenced_entity_name NOT LIKE '#%'
ORDER BY 1;
IF @@ROWCOUNT = 0 PRINT 'none';
SQL
)" | sed 's/^/  /'

[ "$RESULT" = PASS ] && exit 0 || exit 1
