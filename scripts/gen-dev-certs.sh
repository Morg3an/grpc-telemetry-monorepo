#!/usr/bin/env bash
# Generate a development PKI for mutual TLS between gateway and data-service.
#
#   scripts/gen-dev-certs.sh [OUT_DIR]
#
# Creates in OUT_DIR (default: <repo>/certs, git-ignored):
#   ca.pem / ca.key          self-signed development CA
#   server.pem / server.key  data-service cert (serverAuth)
#   client.pem / client.key  gateway cert (clientAuth)
#
# Server SANs: localhost, 127.0.0.1, ::1 and $GRPC_SERVICE_HOST
# (default "data-service", the Compose service name).
#
# Existing files are never overwritten unless FORCE=1 is set.
# Keys are written with mode 0600 and are never printed.
# These certificates are for local development and tests only.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
OUT_DIR="${1:-$ROOT/certs}"
SERVICE_HOST="${GRPC_SERVICE_HOST:-data-service}"
DAYS="${CERT_DAYS:-365}"

command -v openssl >/dev/null 2>&1 || { echo "error: openssl not found" >&2; exit 1; }

if [[ ! "$SERVICE_HOST" =~ ^[A-Za-z0-9.-]+$ ]]; then
    echo "error: GRPC_SERVICE_HOST must be a plain DNS name" >&2
    exit 1
fi

mkdir -p "$OUT_DIR"
chmod 700 "$OUT_DIR"

if [ -e "$OUT_DIR/ca.pem" ] && [ "${FORCE:-0}" != "1" ]; then
    echo "Certificates already exist in $OUT_DIR (set FORCE=1 to regenerate)."
    exit 0
fi

umask 077
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

newkey() {
    openssl genpkey -algorithm EC -pkeyopt ec_paramgen_curve:P-256 -out "$1" 2>/dev/null
}

# 1. Certificate authority
newkey "$OUT_DIR/ca.key"
openssl req -x509 -new -key "$OUT_DIR/ca.key" -sha256 -days "$DAYS" \
    -subj "/CN=grpc-telemetry dev CA" \
    -addext "basicConstraints=critical,CA:TRUE,pathlen:0" \
    -addext "keyUsage=critical,keyCertSign,cRLSign" \
    -out "$OUT_DIR/ca.pem"

# issue NAME CN EXTENSIONS
issue() {
    local name="$1" cn="$2" ext="$3"
    newkey "$OUT_DIR/$name.key"
    openssl req -new -key "$OUT_DIR/$name.key" -subj "/CN=$cn" -out "$WORK/$name.csr"
    printf '%s\n' "$ext" > "$WORK/$name.ext"
    openssl x509 -req -in "$WORK/$name.csr" -sha256 -days "$DAYS" \
        -CA "$OUT_DIR/ca.pem" -CAkey "$OUT_DIR/ca.key" -CAcreateserial \
        -CAserial "$WORK/ca.srl" -extfile "$WORK/$name.ext" \
        -out "$OUT_DIR/$name.pem" 2>/dev/null
}

# 2. Server certificate for the data service
issue server "$SERVICE_HOST" "basicConstraints=critical,CA:FALSE
keyUsage=critical,digitalSignature
extendedKeyUsage=serverAuth
subjectAltName=DNS:localhost,DNS:$SERVICE_HOST,IP:127.0.0.1,IP:::1"

# 3. Client certificate for the gateway
issue client "gateway" "basicConstraints=critical,CA:FALSE
keyUsage=critical,digitalSignature
extendedKeyUsage=clientAuth"

chmod 600 "$OUT_DIR"/*.key
chmod 644 "$OUT_DIR"/*.pem

openssl verify -CAfile "$OUT_DIR/ca.pem" "$OUT_DIR/server.pem" "$OUT_DIR/client.pem" >/dev/null

echo "Wrote development CA, server and client certificates to $OUT_DIR"
echo "Server SANs: localhost, $SERVICE_HOST, 127.0.0.1, ::1"
