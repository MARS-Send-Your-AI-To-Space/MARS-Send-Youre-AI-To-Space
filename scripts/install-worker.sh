#!/usr/bin/env bash
# Download, verify and install a MARS worker binary.
#
# Usage:
#   scripts/install-worker.sh --manifest <https-url-or-local-file> \
#     --install-dir <dir> [--signature <url-or-file>] [--artifact <url-or-file>] \
#     [--target <bun-target>] [--public-key <pem|base64url|@file>]
#
# The operator public key is required from --public-key or
# MARS_WORKER_PUBLIC_KEY. Download URLs must use TLS (https://); no http:// or
# plain downloads. The manifest Ed25519 signature and the artifact SHA-256/size
# are verified before anything is written to the install directory. The
# artifact is never executed by this script.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

MANIFEST=""
SIGNATURE=""
ARTIFACT=""
PUBLIC_KEY="${MARS_WORKER_PUBLIC_KEY:-}"
INSTALL_DIR=""
TARGET=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --manifest)
      MANIFEST="${2:-}"; shift 2 ;;
    --signature)
      SIGNATURE="${2:-}"; shift 2 ;;
    --artifact)
      ARTIFACT="${2:-}"; shift 2 ;;
    --public-key)
      PUBLIC_KEY="${2:-}"; shift 2 ;;
    --install-dir)
      INSTALL_DIR="${2:-}"; shift 2 ;;
    --target)
      TARGET="${2:-}"; shift 2 ;;
    *)
      echo "Unknown installer option: $1" >&2
      exit 2
      ;;
  esac
done

fail() {
  echo "$1" >&2
  exit 1
}

[[ -n "$MANIFEST" ]] || fail "Missing --manifest <https-url-or-local-file>."
[[ -n "$INSTALL_DIR" ]] || fail "Missing --install-dir <dir>."
[[ -n "$PUBLIC_KEY" ]] || fail "Set --public-key or MARS_WORKER_PUBLIC_KEY to the operator public key."

# Reject insecure or unsupported schemes before any network or file access.
check_source() {
  local src="$1"
  local lower
  lower="$(printf '%s' "$src" | tr '[:upper:]' '[:lower:]')"
  case "$lower" in
    https://*) ;;
    *://*)
      fail "Download URL must use TLS (https://)."
      ;;
  esac
}

check_source "$MANIFEST"
if [[ -n "$SIGNATURE" ]]; then check_source "$SIGNATURE"; fi
if [[ -n "$ARTIFACT" ]]; then check_source "$ARTIFACT"; fi

if [[ -z "$TARGET" ]]; then
  os="$(uname -s)"
  arch="$(uname -m)"
  case "$os:$arch" in
    Linux:x86_64) TARGET="bun-linux-x64" ;;
    Linux:aarch64|Linux:arm64) TARGET="bun-linux-arm64" ;;
    Darwin:x86_64) TARGET="bun-darwin-x64" ;;
    Darwin:arm64) TARGET="bun-darwin-arm64" ;;
    MINGW*:x86_64|MSYS*:x86_64|CYGWIN*:x86_64) TARGET="bun-windows-x64" ;;
    *) fail "This platform has no default worker target. Pass --target." ;;
  esac
fi

case "$TARGET" in
  bun-linux-x64|bun-linux-arm64|bun-darwin-x64|bun-darwin-arm64|bun-windows-x64) ;;
  *) fail "Unknown worker target: $TARGET" ;;
esac

BUN_BIN="${BUN:-bun}"
VERIFY_TOOL="$SCRIPT_DIR/verify-worker-artifact.ts"
TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/mars-worker-install.XXXXXX")"
cleanup() {
  rm -rf "$TMP_DIR"
}
trap cleanup EXIT

fetch_to() {
  local src="$1"
  local dest="$2"
  local lower
  lower="$(printf '%s' "$src" | tr '[:upper:]' '[:lower:]')"
  if [[ "$lower" == https://* ]]; then
    if ! command -v curl >/dev/null 2>&1; then
      fail "curl is required to download over TLS."
    fi
    if ! curl --fail --silent --show-error --location --proto '=https' --tlsv1.2 --output "$dest" "$src"; then
      fail "The worker download failed."
    fi
  elif [[ "$lower" == *://* ]]; then
    fail "Download URL must use TLS (https://)."
  else
    [[ -f "$src" ]] || fail "The worker artifact is missing."
    cp "$src" "$dest" || fail "The worker artifact could not be read."
  fi
}

fetch_to "$MANIFEST" "$TMP_DIR/manifest.json"

if [[ -z "$SIGNATURE" ]]; then
  SIGNATURE="${MANIFEST}.sig"
  check_source "$SIGNATURE"
fi
fetch_to "$SIGNATURE" "$TMP_DIR/manifest.json.sig"

SELECTED_FILE="$("$BUN_BIN" "$VERIFY_TOOL" select --manifest "$TMP_DIR/manifest.json" --target "$TARGET")" \
  || fail "The worker manifest is not valid."
case "$SELECTED_FILE" in
  ""|*/*|*\\*|.*) fail "The worker manifest is not valid." ;;
esac

if [[ -z "$ARTIFACT" ]]; then
  case "$(printf '%s' "$MANIFEST" | tr '[:upper:]' '[:lower:]')" in
    https://*)
      ARTIFACT="${MANIFEST%/*}/$SELECTED_FILE"
      ;;
    *://*)
      fail "Download URL must use TLS (https://)."
      ;;
    *)
      ARTIFACT="$(dirname "$MANIFEST")/$SELECTED_FILE"
      ;;
  esac
fi
check_source "$ARTIFACT"
fetch_to "$ARTIFACT" "$TMP_DIR/artifact"

if ! "$BUN_BIN" "$VERIFY_TOOL" verify \
  --manifest "$TMP_DIR/manifest.json" \
  --signature "$TMP_DIR/manifest.json.sig" \
  --artifact "$TMP_DIR/artifact" \
  --target "$TARGET" \
  --public-key "$PUBLIC_KEY" >"$TMP_DIR/verify.out" 2>"$TMP_DIR/verify.err"; then
  cat "$TMP_DIR/verify.err" >&2
  fail "The worker artifact did not verify. Nothing was installed."
fi

# Only verified bytes reach the install directory. Never execute them here.
mkdir -p "$INSTALL_DIR"
DEST_NAME="${MARS_WORKER_INSTALL_NAME:-mars-worker}"
if [[ "$TARGET" == bun-windows-* ]]; then
  DEST_NAME="${DEST_NAME}.exe"
fi
DEST="$INSTALL_DIR/$DEST_NAME"
TMP_DEST="$INSTALL_DIR/.$DEST_NAME.tmp.$$"
if ! install -m 0755 "$TMP_DIR/artifact" "$TMP_DEST"; then
  rm -f "$TMP_DEST"
  fail "The verified worker could not be installed."
fi
mv -f "$TMP_DEST" "$DEST"
echo "Installed verified worker ($TARGET) to $DEST"
cat "$TMP_DIR/verify.out"
