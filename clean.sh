#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ENV_FILE="$ROOT_DIR/neo4j.env"

usage() {
  cat << 'EOF'
Usage:
  ./clean.sh           Stop Neo4j containers (keeps data volumes)
  ./clean.sh --volumes Stop Neo4j and remove volumes (DELETES ALL NEO4J DATA)
EOF
}

if [[ "${1:-}" == "-h" || "${1:-}" == "--help" ]]; then
  usage
  exit 0
fi

if [[ "${1:-}" == "--volumes" ]]; then
  echo "Stopping Neo4j and removing volumes (THIS WILL DELETE ALL NEO4J DATA)..."
  docker compose --env-file "$ENV_FILE" down -v
  exit 0
fi

if [[ -n "${1:-}" ]]; then
  echo "Unknown option: $1"
  usage
  exit 1
fi

echo "Stopping Neo4j (keeping volumes/data)..."
docker compose --env-file "$ENV_FILE" down
