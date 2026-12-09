#!/bin/sh
set -eu
cd "$(dirname "$0")"

image=${IMAGE:-ghcr.io/wyh/pinbox:latest}
name=${CONTAINER_NAME:-pinbox}
volume=${DATA_VOLUME:-pinbox-data}
bind=${BIND_ADDRESS:-127.0.0.1}
port=${HOST_PORT:-8080}

if [ ! -r .env ]; then
  echo 'Create a readable .env beside run.sh before starting.' >&2
  exit 1
fi

if [ -z "${CONTAINER_NAME:-}" ] && ! docker container inspect "$name" >/dev/null 2>&1 &&
   docker container inspect temporary-share >/dev/null 2>&1; then
  name=temporary-share
fi
if [ -z "${DATA_VOLUME:-}" ] && ! docker volume inspect "$volume" >/dev/null 2>&1 &&
   docker volume inspect temporary-share-data >/dev/null 2>&1; then
  volume=temporary-share-data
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
