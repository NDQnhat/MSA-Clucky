#!/usr/bin/env bash
source deploy/ssh.sh
[[ "$RELEASE_ID" =~ ^[0-9a-f]{40}-[0-9]+-[0-9]+$ ]] || exit 1
[[ "$GITHUB_ACTOR" =~ ^[A-Za-z0-9_.-]+(\[bot\])?$ ]] || exit 1
backend="$VPS_WORKDIR/backend/incoming/$RELEASE_ID"
frontend="$VPS_WORKDIR/frontend/incoming/$RELEASE_ID"
registry="$VPS_WORKDIR/.registry-$RELEASE_ID"
mode=incremental
if [[ "$GITHUB_EVENT_NAME" == workflow_dispatch ]]; then mode=full; fi
remote "set -e; umask 077; command -v python3 >/dev/null; command -v flock >/dev/null; docker compose version >/dev/null;
  mkdir -p '$VPS_WORKDIR/backend/incoming' '$VPS_WORKDIR/frontend/incoming'
  mkdir '$backend' '$frontend' '$registry'"
cleanup_registry() {
  remote "rm -f -- '$registry/config.json'; rmdir -- '$registry'" || true
}
trap cleanup_registry EXIT
printf '%s' "$REGISTRY_TOKEN" | remote "umask 077; DOCKER_CONFIG='$registry' docker login ghcr.io --username '$GITHUB_ACTOR' --password-stdin"
SECONDS=0
scp -r -P "$DEPLOY_PORT" "${options[@]}" backend-bundle/* "$target:$backend/"
scp -r -P "$DEPLOY_PORT" "${options[@]}" bundle/* "$target:$frontend/"
printf 'Manifest upload: %ss\n' "$SECONDS"
remote "set -e; cd '$backend'; sha256sum --strict --quiet --check SHA256SUMS"
python3 - <<'PY' | remote "cd '$VPS_WORKDIR' && umask 077 && DOCKER_CONFIG='$registry' VPS_WORKDIR='$VPS_WORKDIR' VPS_HOST='$DEPLOY_HOST' flock -w 600 .rollout.lock python3 -B '$backend/rollout.py' '$RELEASE_ID' '$mode'"
import json, os, sys
sys.path.insert(0, "deploy/backend")
from prepare import validate_environment
settings = validate_environment(os.environ["BACKEND_ENV_JSON"])
json.dump({"backend": json.dumps(settings), "firebase": os.environ["FIREBASE_SERVICE_ACCOUNT_JSON"],
           "project": os.environ["EXPECTED_FIREBASE_PROJECT_ID"]}, sys.stdout)
PY
