#!/bin/sh
set -eu
cd "$(dirname "$0")"

image=${IMAGE:-ghcr.io/wyh/temporary-share:latest}
name=${CONTAINER_NAME:-temporary-share}
volume=${DATA_VOLUME:-temporary-share-data}
bind=${BIND_ADDRESS:-127.0.0.1}
port=${HOST_PORT:-8080}

if [ ! -r .env ]; then
  echo 'Create a readable .env beside run.sh before starting.' >&2
  exit 1
fi

docker pull "$image"
docker volume create "$volume" >/dev/null
docker run --rm --env-file .env -e DB_PATH=/tmp/preflight.sqlite --entrypoint node "$image" --input-type=module -e '
await import("./server.mjs")
process.exit(0)
'
if docker container inspect "$name" >/dev/null 2>&1; then
  docker rm -f "$name" >/dev/null
fi
docker run -d --name "$name" --restart unless-stopped --init \
  --env-file .env -p "$bind:$port:8080" -v "$volume:/data" "$image"
