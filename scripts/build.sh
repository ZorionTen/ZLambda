#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BIN_DIR="$ROOT_DIR/bin"

CADDY_VERSION="${CADDY_VERSION:-2.11.9}"
EGET_VERSION="${EGET_VERSION:-1.3.4}"

OS="$(uname -s)"
case "$OS" in
  Linux) OS_NAME="linux" ;;
  Darwin) OS_NAME="darwin" ;;
  *)
    echo "Unsupported operating system: $OS" >&2
    exit 1
    ;;
esac

ARCH="$(uname -m)"
case "$ARCH" in
  x86_64|amd64) ARCH_NAME="amd64" ;;
  aarch64|arm64) ARCH_NAME="arm64" ;;
  *)
    echo "Unsupported architecture: $ARCH" >&2
    exit 1
    ;;
esac

mkdir -p "$BIN_DIR"
TMP_DIR="$(mktemp -d)"
cleanup() {
  rm -rf "$TMP_DIR"
}
trap cleanup EXIT

# --- Caddy ---------------------------------------------------------------
CADDY_URL="https://github.com/caddyserver/caddy/releases/download/v${CADDY_VERSION}/caddy_${CADDY_VERSION}_${OS_NAME}_${ARCH_NAME}.tar.gz"
echo "Downloading Caddy v${CADDY_VERSION} (${OS_NAME}_${ARCH_NAME})..."
curl -fsSL "$CADDY_URL" -o "$TMP_DIR/caddy.tar.gz"
mkdir -p "$TMP_DIR/caddy"
tar -xzf "$TMP_DIR/caddy.tar.gz" -C "$TMP_DIR/caddy" caddy
cp "$TMP_DIR/caddy/caddy" "$BIN_DIR/caddy"
chmod +x "$BIN_DIR/caddy"

# --- eget ----------------------------------------------------------------
EGET_URL="https://github.com/zyedidia/eget/releases/download/v${EGET_VERSION}/eget-${EGET_VERSION}-${OS_NAME}_${ARCH_NAME}.tar.gz"
echo "Downloading eget v${EGET_VERSION} (${OS_NAME}_${ARCH_NAME})..."
curl -fsSL "$EGET_URL" -o "$TMP_DIR/eget.tar.gz"
mkdir -p "$TMP_DIR/eget"
tar -xzf "$TMP_DIR/eget.tar.gz" -C "$TMP_DIR/eget"
EGET_BIN="$(find "$TMP_DIR/eget" -type f -name eget -perm -u+x | head -n 1 || true)"
if [ -z "$EGET_BIN" ]; then
  EGET_BIN="$(find "$TMP_DIR/eget" -type f -name eget | head -n 1 || true)"
fi
if [ -z "$EGET_BIN" ]; then
  echo "Could not find eget binary in downloaded archive" >&2
  exit 1
fi
cp "$EGET_BIN" "$BIN_DIR/eget"
chmod +x "$BIN_DIR/eget"

echo "Caddy: $("$BIN_DIR/caddy" version)"
echo "eget: $("$BIN_DIR/eget" --version)"
