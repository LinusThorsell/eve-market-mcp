#!/bin/sh
set -eu

case "${1:-tunnel}" in
  tunnel)
    : "${EVE_ESI_CONTACT:?Set EVE_ESI_CONTACT in the Docker environment}"
    : "${CONTROL_PLANE_TUNNEL_ID:?Set CONTROL_PLANE_TUNNEL_ID in the Docker environment}"
    : "${CONTROL_PLANE_API_KEY:?Set CONTROL_PLANE_API_KEY in the Docker environment}"
    exec node /app/src/container.js tunnel-client run \
      --mcp.command='eve-market stdio' \
      --mcp.stdio-send-initialized-notification \
      --health.listen-addr=127.0.0.1:8080 \
      --control-plane.api-key=env:CONTROL_PLANE_API_KEY
    ;;
  stdio)
    unset CONTROL_PLANE_API_KEY
    exec node /app/src/index.js
    ;;
  worker)
    unset CONTROL_PLANE_API_KEY
    exec node /app/src/index.js worker
    ;;
  login)
    shift
    unset CONTROL_PLANE_API_KEY
    exec node /app/src/index.js login --manual "$@"
    ;;
  logout)
    unset CONTROL_PLANE_API_KEY
    exec node /app/src/index.js logout
    ;;
  *)
    printf '%s\n' 'Available commands: tunnel, stdio, worker, login, logout' >&2
    exit 2
    ;;
esac
