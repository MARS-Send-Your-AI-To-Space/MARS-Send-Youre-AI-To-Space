#!/usr/bin/env bash
# Build single-file MARS worker executables and a signed artifact manifest.
#
# Required environment:
#   MARS_WORKER_SIGNING_KEY_FILE  path to an Ed25519 PKCS8 PEM signing key
#                                 (never commit the key; operator secret)
# Optional environment:
#   TARGETS            space-separated bun targets (default: Linux x64/arm64,
#                      macOS x64/arm64 and Windows x64)
#   MARS_WORKER_DIST   output directory (default: dist/worker, git-ignored)
#   MARS_WORKER_VERSION version string in the manifest (default: 0.1.0)
#   BUN                bun executable (default: bun)
#
# Outputs go under dist/worker/ and are never committed. The compiled binary is
# the worker CLI; run it as `mars-worker-<target> start <join-line>` (or
# `mars-worker-<target> worker start <join-line>`) and `mars-worker-<target> stop`.
# Real macOS notarization and Windows Authenticode signing need operator
# credentials and are not done here.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

BUN="${BUN:-bun}"
DIST="${MARS_WORKER_DIST:-dist/worker}"
VERSION="${MARS_WORKER_VERSION:-0.1.0}"
TARGETS="${TARGETS:-bun-linux-x64 bun-linux-arm64 bun-darwin-x64 bun-darwin-arm64 bun-windows-x64}"
KEY_FILE="${MARS_WORKER_SIGNING_KEY_FILE:-}"

if [[ -z "$KEY_FILE" || ! -f "$KEY_FILE" ]]; then
  echo "Set MARS_WORKER_SIGNING_KEY_FILE to an Ed25519 PKCS8 PEM signing key." >&2
  echo "Never commit the signing key. Unsigned worker builds are not produced." >&2
  exit 1
fi

mkdir -p "$DIST"

for target in $TARGETS; do
  case "$target" in
    bun-linux-x64|bun-linux-arm64|bun-darwin-x64|bun-darwin-arm64|bun-windows-x64) ;;
    *)
      echo "Unknown worker target: $target" >&2
      exit 1
      ;;
  esac
  suffix="${target#bun-}"
  if [[ "$target" == bun-windows-* ]]; then
    filename="mars-worker-${suffix}.exe"
  else
    filename="mars-worker-${suffix}"
  fi
  out="$DIST/$filename"
  "$BUN" build --compile --target="$target" apps/cli/src/worker-entry.ts --outfile "$out"
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$out"
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$out"
  else
    "$BUN" -e 'import { createHash } from "node:crypto"; import { readFileSync } from "node:fs"; console.log(createHash("sha256").update(readFileSync(process.argv[1])).digest("hex"), process.argv[1]);' "$out"
  fi
done

"$BUN" "$ROOT/scripts/worker-artifacts.ts" manifest \
  --dir "$DIST" \
  --version "$VERSION" \
  --targets "$TARGETS" \
  --key "$KEY_FILE"
