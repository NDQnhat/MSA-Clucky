#!/usr/bin/env bash
set -Eeuo pipefail
umask 077

VPS_WORKDIR=${VPS_WORKDIR:-/opt/clucky}
ROOT="$VPS_WORKDIR/backend"
ACTION=${1:-}
RELEASE_ID=${2:-}
tools=$(dirname "$0")
if [[ ! -f "$tools/release_probe.py" ]]; then tools="$tools/.."; fi
mapfile -t SERVICES < <(cd "$tools" && python3 -c 'from release_probe import JAVA; print(*JAVA, sep="\n")')
mapfile -t ALL_DEPLOY_SERVICES < <(cd "$tools" && python3 -c 'from release_probe import BACKEND; print(*BACKEND, sep="\n")')
(( ${#SERVICES[@]} > 2 && ${#ALL_DEPLOY_SERVICES[@]} >= ${#SERVICES[@]} )) || exit 1
selected=("${@:3}")
if [[ "$ACTION" == rollback || ${#selected[@]} == 0 ]]; then
  selected=(postgres redis kafka "${ALL_DEPLOY_SERVICES[@]}")
fi
for name in "${selected[@]}"; do
  [[ " postgres redis kafka ${ALL_DEPLOY_SERVICES[*]} " == *" $name "* ]] || exit 1
done
fail() { printf '%s\n' "$*" >&2; exit 1; }
valid_id() { [[ "$1" =~ ^[0-9a-f]{40}-[0-9]+-[0-9]+$ ]]; }
[[ "$VPS_WORKDIR" =~ ^/([A-Za-z0-9_-][A-Za-z0-9._-]*/)*[A-Za-z0-9_-][A-Za-z0-9._-]*$ ]] || fail 'Invalid VPS_WORKDIR.'
[[ "$ACTION" == apply || "$ACTION" == rollback ]] || fail 'Usage: deploy.sh apply RELEASE_ID | rollback RELEASE_ID'
valid_id "$RELEASE_ID" || fail 'Invalid release ID.'
[[ ! -L "$ROOT" && ! -L "$ROOT/releases" && ! -L "$ROOT/backups" ]] || fail 'Invalid backend directory.'
mkdir -p "$ROOT/releases" "$ROOT/backups"
exec 9>"$ROOT/deploy.lock"
flock -w 600 9 || fail 'Another backend deploy is running.'
docker compose version >/dev/null

compose() {
  local overrides=()
  if [[ -f "$ROOT/releases/$RELEASE_ID/images.json" ]]; then
    overrides=(-f "$ROOT/releases/$RELEASE_ID/images.json")
  fi
  docker compose --project-name clucky-backend --project-directory "$ROOT/releases/$RELEASE_ID" \
    --env-file "$ROOT/releases/$RELEASE_ID/runtime.env" -f "$ROOT/releases/$RELEASE_ID/compose.yml" "${overrides[@]}" "$@"
}

if [[ "$ACTION" == apply ]]; then
  incoming="$ROOT/incoming/$RELEASE_ID"
  [[ -d "$incoming" && ! -L "$incoming" && ! -e "$ROOT/releases/$RELEASE_ID" ]] || fail 'Release missing or already applied; rerun all jobs for a new release ID.'
  if [[ ! -L "$ROOT/current" ]] && docker container inspect clucky-postgres >/dev/null 2>&1; then
    fail 'Legacy clucky-postgres found. Plan data migration before starting the new stack; nothing was deleted.'
  fi
  (
    cd "$incoming"
    sha256sum --check --strict SHA256SUMS
    [[ -s images.json ]] || fail 'Missing digest manifest.'
  )
  (
    configuration=$(cat "$incoming/configuration-revision")
    [[ "$configuration" =~ ^[0-9a-f]{40}$ ]] || fail 'Invalid configuration revision.'
    [[ ! -L "$ROOT/configs" && ! -L "$ROOT/configs/$configuration" ]] || fail 'Invalid configuration directory.'
    mkdir -p "$ROOT/configs"
    if [[ -d "$ROOT/configs/$configuration" ]]; then
      diff -qr "$incoming/config-repo" "$ROOT/configs/$configuration" >/dev/null || fail 'Configuration revision does not match stored files.'
    else
      mv "$incoming/config-repo" "$ROOT/configs/$configuration"
    fi
    # Only the tracked YAML snapshot is bind-mounted. Its parent remains private.
    snapshot="$ROOT/configs/$configuration"
    chmod 755 "$snapshot"
    find "$snapshot" -maxdepth 1 -type f -name '*.yml' -exec chmod 644 {} +
  )
  mv "$incoming" "$ROOT/releases/$RELEASE_ID"
else
  [[ "${SCHEMA_COMPATIBLE_ROLLBACK:-}" == yes ]] || fail 'Review schema compatibility, then explicitly set SCHEMA_COMPATIBLE_ROLLBACK=yes. No database downgrade is performed.'
  [[ -d "$ROOT/releases/$RELEASE_ID" && ! -L "$ROOT/releases/$RELEASE_ID" ]] || fail 'Unknown rollback release.'
fi

on_failure() {
  local code=$?
  trap - ERR
  printf 'Backend release failed. Data/backup retained; do not down -v or reset Flyway. Review health and schema compatibility before rollback.\n' >&2
  compose ps -a >&2 || true
  # Keep stack traces and private environment values off the Actions log.
  for service in "${ALL_DEPLOY_SERVICES[@]}"; do
    compose logs --no-log-prefix --tail 300 "$service" 2>/dev/null | python3 -c '
import re, sys
text = sys.stdin.read()
markers = ("password authentication failed", "too many clients", "connection refused",
           "Connection timed out", "checksum mismatch", "Failed to bind properties",
           "could not resolve placeholder", "migration failed", "schema-validation", "does not exist",
           "authentication failed", "already exists", "permission denied", "out of memory", "NOAUTH",
           "JWT_SECRET", "Unable to obtain connection", "Config Server", "database system is starting up",
           "relation", "not-null constraint", "duplicate key", "No qualifying bean", "Migrations have failed",
           "Unsupported Database", "could not initialize class", "Invalid configuration", "Failed to configure a DataSource")
causes = re.findall(r"(?:Caused by: |^)(?:[a-zA-Z0-9_$.]+\.)?([A-Za-z0-9_$]+(?:Exception|Error))\b", text, re.M)
if causes or "Application run failed" in text or "APPLICATION FAILED" in text or "Traceback" in text:
    print(sys.argv[1], "causes:", list(dict.fromkeys(causes))[-10:], "signals:",
          [x for x in markers if x.lower() in text.lower()], "codes:",
          sorted(set(re.findall(r"(?:SQL State\s*: |SQLSTATE\[)([A-Z0-9]{5})", text))),
          "beans:", sorted(set(re.findall(r"bean with name \x27([A-Za-z0-9_.]+)\x27", text)))[:10])
' "$service" >&2 || true
  done
  exit "$code"
}
trap on_failure ERR

compose config --quiet
if [[ "$ACTION" == apply ]]; then
  SECONDS=0
  pull=()
  for service in "${selected[@]}"; do
    if [[ " ${ALL_DEPLOY_SERVICES[*]} " == *" $service "* ]]; then pull+=("$service"); fi
  done
  if (( ${#pull[@]} )); then compose pull --policy missing "${pull[@]}"; fi
  printf 'Backend image pull: %ss\n' "$SECONDS"
fi
SECONDS=0
activate() {
  local timeout=$1 name
  shift
  local targets=()
  for name in "$@"; do
    if [[ " ${selected[*]} " == *" $name "* ]]; then targets+=("$name"); fi
  done
  if (( ${#targets[@]} )); then
    local flags=(--no-build --pull never)
    if [[ "$1" == postgres ]]; then flags=(); fi
    compose up -d --no-deps "${flags[@]}" --wait --wait-timeout "$timeout" "${targets[@]}"
  fi
}
if [[ " ${selected[*]} " == *" kafka "* ]]; then
  compose run --rm --no-deps --user 0 --entrypoint chown kafka 1000:1000 /tmp/kraft-combined-logs
fi
activate 240 postgres redis kafka
printf 'Infrastructure readiness: %ss\n' "$SECONDS"
SECONDS=0
backup="$ROOT/backups/$RELEASE_ID-$(date -u +%Y%m%dT%H%M%SZ).dump"
compose exec -T postgres sh -c 'exec pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB" --format=custom' > "$backup.tmp"
mv "$backup.tmp" "$backup"
printf 'PostgreSQL backup: %ss\n' "$SECONDS"
SECONDS=0
activate 240 config-server
if [[ "$ACTION" == apply ]]; then
  compose exec -T config-server sh -ec 'for file in /config-repo/application.yml /config-repo/application-prod.yml /config-repo/*.yml; do test -r "$file"; done'
fi
activate 240 discovery-server
business=()
for service in "${ALL_DEPLOY_SERVICES[@]}"; do
  case "$service" in config-server|discovery-server|api-gateway) continue ;; esac
  business+=("$service")
done
activate 360 "${business[@]}"
activate 240 api-gateway

registered=false
for attempt in $(seq 1 60); do
  if compose exec -T api-gateway sh -ec '
    if [ -n "${EUREKA_PASSWORD:-}" ]; then
      auth=$(printf "%s:%s" "$EUREKA_USERNAME" "$EUREKA_PASSWORD" | base64 -w 0)
      printf "Authorization: Basic %s\n" "$auth"
    fi | curl --fail --silent --max-time 5 -H @- -H "Accept: application/json" http://discovery-server:8761/eureka/apps
  ' |
    python3 -c 'import json,sys; data=json.load(sys.stdin)["applications"].get("application", []); apps=data if isinstance(data,list) else [data]; expected=set(sys.argv[1:]); healthy={app["name"].lower() for app in apps if any(item.get("status")=="UP" for item in (app.get("instance",[]) if isinstance(app.get("instance",[]),list) else [app["instance"]]))}; sys.exit(0 if expected <= healthy else 1)' "${SERVICES[@]:2}"; then
    registered=true; break
  fi
  sleep 5
done
[[ "$registered" == true ]] || fail 'Not all business services and Gateway registered UP in Eureka.'
printf 'Backend activation and Eureka readiness: %ss\n' "$SECONDS"
if [[ -L "$ROOT/current" ]]; then
  previous=$(readlink "$ROOT/current")
  [[ "$previous" =~ ^releases/[0-9a-f]{40}-[0-9]+-[0-9]+$ ]] || fail 'Invalid current release link.'
  ln -sfn "$previous" "$ROOT/.previous.new"
  mv -Tf "$ROOT/.previous.new" "$ROOT/previous"
fi
ln -sfn "releases/$RELEASE_ID" "$ROOT/.current.new"
mv -Tf "$ROOT/.current.new" "$ROOT/current"
trap - ERR
printf 'Backend release healthy: %s. Sample accounts/passwords were kept unchanged.\n' "$RELEASE_ID"
compose ps
