#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ENV_FILE="$ROOT_DIR/neo4j.env"
EXAMPLE_ENV_FILE="$ROOT_DIR/neo4j.env.example"

if [[ ! -f "$ENV_FILE" ]]; then
  if [[ -f "$EXAMPLE_ENV_FILE" ]]; then
    echo "neo4j.env not found. Creating it from neo4j.env.example..."
    cp "$EXAMPLE_ENV_FILE" "$ENV_FILE"
  else
    echo "neo4j.env not found and neo4j.env.example is missing."
    echo "Create neo4j.env with at least: NEO4J_AUTH=neo4j/<password>"
    exit 1
  fi
fi

echo "Starting services (docker compose)..."
docker compose --env-file "$ENV_FILE" up -d ollama
docker compose --env-file "$ENV_FILE" run --rm ollama-pull
docker compose --env-file "$ENV_FILE" up -d neo4j

echo "Neo4j Browser: http://localhost:7474"
echo "Bolt URI: neo4j://localhost:7687"
echo "Ollama: http://localhost:11434"
