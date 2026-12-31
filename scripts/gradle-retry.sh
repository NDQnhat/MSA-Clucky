#!/usr/bin/env bash
set -euo pipefail
cd backend
log=$(mktemp)
trap 'rm -f "$log"' EXIT
if [[ ${1:-} == test ]]; then
  args=(test --continue)
else
  args=(":${SERVICE:?}:bootJar" --build-cache)
fi
args+=(--no-daemon --max-workers=2)
for attempt in 1 2 3; do
  if bash gradlew "${args[@]}" 2>&1 | tee "$log"; then break; fi
  if (( attempt == 3 )) || ! grep -Eq 'Could not resolve|Could not find .*\.(pom|jar)|Could not download|Read timed out|Connection reset|UnknownHostException' "$log"; then
    exit 1
  fi
  echo "::warning::Retrying Gradle dependency resolution after attempt $attempt"
  if (( attempt == 1 )); then args+=(--refresh-dependencies); fi
  sleep "$((attempt * 10))"
done
if [[ ${1:-} != test ]]; then
  mkdir -p ../image-context
  cp "$SERVICE/build/libs/$SERVICE-0.1.0-SNAPSHOT.jar" ../image-context/app.jar
fi
