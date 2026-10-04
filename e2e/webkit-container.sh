#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."

version=$(node -p 'require("@playwright/test/package.json").version')
container="slate-webkit-$$"
trap 'docker rm -f "$container" >/dev/null 2>&1 || true' EXIT
docker run -d --name "$container" --network host --ipc host \
  -v "$PWD/node_modules:/work/node_modules:ro" \
  "mcr.microsoft.com/playwright:v${version}-noble" \
  node /work/node_modules/@playwright/test/cli.js run-server --host 127.0.0.1 --port 0 >/dev/null

endpoint=""
for ((attempt=0; attempt<30; attempt++)); do
  endpoint=$(docker logs "$container" 2>&1 | sed -n 's/^Listening on //p')
  if [[ -n "$endpoint" ]]; then break; fi
  if [[ $(docker inspect --format '{{.State.Running}}' "$container") != true ]]; then
    docker logs "$container"
    exit 1
  fi
  sleep 1
done
if [[ -z "$endpoint" ]]; then
  docker logs "$container"
  echo 'WebKit test server did not start within 30 seconds' >&2
  exit 1
fi
project_args=(--project=webkit)
for arg in "$@"; do
  if [[ $arg == --project || $arg == --project=* ]]; then project_args=(); fi
done
PW_TEST_CONNECT_WS_ENDPOINT="$endpoint" node node_modules/@playwright/test/cli.js test "${project_args[@]}" "$@"
