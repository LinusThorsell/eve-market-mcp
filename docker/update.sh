#!/usr/bin/env bash
set -euo pipefail

cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.."
name=eve-market-mcp
env_file=.env.docker

fail() {
  printf '%s\n' "$*" >&2
  exit 1
}

if (( $# != 0 )) && [[ $# != 2 || $1 != --network || -z $2 ]]; then
  fail "Usage: $0 [--network NAME]"
fi

[[ -r "$env_file" ]] || fail "Could not read $env_file in $PWD."
exec 9>.docker-update.lock
flock -n 9 || fail "Could not lock this checkout for a Docker update. Check that flock is installed and no update is running."

old_id=$(docker container inspect --format '{{.Id}}' "$name")
old_running=$(docker container inspect --format '{{.State.Running}}' "$old_id")
network=$(docker container inspect --format '{{.HostConfig.NetworkMode}}' "$old_id")
network_args=()
if (( $# )); then network=$2; fi
if [[ -n "$network" && "$network" != default ]]; then network_args=(--network "$network"); fi
mount=$(docker container inspect --format '{{range .Mounts}}{{if eq .Destination "/var/lib/eve-market"}}{{.Type}}{{"\t"}}{{if eq .Type "volume"}}{{.Name}}{{else}}{{.Source}}{{end}}{{"\t"}}{{.RW}}{{end}}{{end}}' "$old_id")
IFS=$'\t' read -r mount_type mount_source mount_writable <<<"$mount"
[[ ( "$mount_type" == bind || "$mount_type" == volume ) && -n "$mount_source" && "$mount_writable" == true ]] ||
  fail "The existing container needs a writable bind mount or Docker volume at /var/lib/eve-market."
mount_arg="type=$mount_type,source=$mount_source,target=/var/lib/eve-market"
restart=$(docker container inspect --format '{{with .HostConfig.RestartPolicy}}{{.Name}}{{if and (eq .Name "on-failure") (gt .MaximumRetryCount 0)}}:{{.MaximumRetryCount}}{{end}}{{end}}' "$old_id")
log_config=$(docker container inspect --format '{{.HostConfig.LogConfig.Type}}{{range $key, $value := .HostConfig.LogConfig.Config}}{{printf "\n%s=%s" $key $value}}{{end}}' "$old_id")
mapfile -t log_settings <<<"$log_config"
log_args=()
if [[ -n "${log_settings[0]}" ]]; then
  log_args=(--log-driver "${log_settings[0]}")
  for option in "${log_settings[@]:1}"; do
    log_args+=(--log-opt "$option")
  done
fi

revision=$(git describe --always --dirty --abbrev=12 2>/dev/null || printf '%s' local)
temp_dir=$(mktemp -d)
candidate_id=
rollout_started=false

cleanup() {
  local result=$?
  trap - EXIT INT TERM
  if (( result != 0 )); then
    if [[ -n "$candidate_id" ]]; then
      docker rm -f "$candidate_id" >/dev/null || printf 'Could not remove the failed replacement.\n' >&2
    fi
    if [[ "$rollout_started" == true ]]; then
      local old_name
      old_name=$(docker container inspect --format '{{.Name}}' "$old_id") || old_name=
      if [[ "$old_name" == "/$name" ]] || docker rename "$old_id" "$name"; then
        if [[ "$old_running" == false ]] || docker start "$old_id" >/dev/null; then
          printf 'Restored the previous container.\n' >&2
        else
          printf 'Could not restart the previous container %s.\n' "$old_id" >&2
        fi
      else
        printf 'Could not restore the previous container %s.\n' "$old_id" >&2
      fi
    fi
  fi
  rm -f -- "$temp_dir/image-id"
  rmdir -- "$temp_dir"
  exit "$result"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

docker build --iidfile "$temp_dir/image-id" --build-arg "EVE_MCP_REVISION=$revision" --tag "$name:local" .
image_id=$(<"$temp_dir/image-id")
docker run --rm --entrypoint node "$image_id" --input-type=module -e '
  import { version } from "/app/src/config.js";
  import { readFileSync } from "node:fs";
  const packageVersion = JSON.parse(readFileSync("/app/package.json", "utf8")).version;
  if (!version || version !== packageVersion || process.env.EVE_MCP_REVISION !== process.argv[1]) {
    throw new Error("The new image failed its version and revision check.");
  }
  console.log(`Built eve-market-mcp ${version} (${process.env.EVE_MCP_REVISION})`);
' "$revision"

timestamp=$(date -u +%Y%m%dT%H%M%SZ)
backup="$name-old-$timestamp-${old_id:0:12}"
candidate_id=$(docker create --init --name "$name-update-$timestamp-$$" --restart "${restart:-no}" \
  --env-file "$env_file" --mount "$mount_arg" "${network_args[@]}" "${log_args[@]}" "$image_id")

rollout_started=true
if [[ "$old_running" == true ]]; then
  docker stop "$old_id" >/dev/null
fi
docker rename "$old_id" "$backup"
docker rename "$candidate_id" "$name"
docker start "$candidate_id" >/dev/null

deadline=$((SECONDS + 150))
while (( SECONDS < deadline )); do
  status=$(docker container inspect --format '{{.State.Status}} {{if .State.Health}}{{.State.Health.Status}}{{end}}' "$candidate_id")
  case "$status" in
    'running healthy')
      printf 'Updated %s. Previous container is saved as %s.\n' "$name" "$backup"
      exit 0
      ;;
    'running starting') sleep 2 ;;
    *) fail "Replacement did not become healthy ($status)." ;;
  esac
done
fail "Replacement did not become healthy within 150 seconds."
