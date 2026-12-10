#!/usr/bin/env bash
set -e

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" >/dev/null 2>&1 && pwd)"
cd "$DIR"

# Load ../.env as plain KEY=VALUE pairs (not executed as shell).
# Variables already set in the environment take precedence, as in the gateway.
if [ -f ../.env ]; then
    while IFS='=' read -r key value || [ -n "$key" ]; do
        [[ "$key" =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]] || continue
        [ -n "${!key+x}" ] && continue
        value="${value%\"}"; value="${value#\"}"
        export "$key=$value"
    done < ../.env
fi

if [ ! -d ".venv" ]; then
    echo "Creating virtual environment..."
    python3 -m venv .venv
    ./.venv/bin/pip install -r requirements.txt
fi

if [ ! -f "generated/telemetry_pb2.py" ]; then
    echo "Compiling protobuf stubs..."
    ./.venv/bin/python codegen.py
fi

echo "Starting Python gRPC Data Service..."
exec ./.venv/bin/python server.py "$@"
