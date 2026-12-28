#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."
[[ $(uname -s) == Darwin ]] || { echo "Requires macOS" >&2; exit 1; }

export CARGO_TARGET_DIR="$PWD/src-tauri/target"
release="$CARGO_TARGET_DIR/release"
app="$release/bundle/macos/MARS.app"
iconset="$CARGO_TARGET_DIR/mars.iconset"
mkdir -p "$iconset"
for size in 16 32 128 256 512; do
  for scale in 1 2; do
    suffix=""
    if [[ $scale == 2 ]]; then suffix="@2x"; fi
    pixels=$((size * scale))
    sips -z "$pixels" "$pixels" assets/mars.png \
      --out "$iconset/icon_${size}x${size}$suffix.png" >/dev/null
  done
done
iconutil -c icns "$iconset" -o "$CARGO_TARGET_DIR/mars.icns"

bunx --package @tauri-apps/cli@2.13.1 tauri build --no-sign --bundles app \
  --config '{"bundle":{"active":true,"icon":["target/mars.icns","icons/icon.png"]}}' -- --locked

# Preserve Bun's relative workspace and native addon links, not just their targets.
runtime="$app/Contents/Resources/workbench"
ditto "$release/workbench" "$runtime"
test -x "$runtime/bun"
test -s "$runtime/desktop-service.js"
test -s "$runtime/apps/shell/src/runtime/workbench.ts"
codesign --force --sign - "$app"
bun scripts/package.ts --smoke-installed "$runtime"
codesign --verify --deep --strict "$app"
echo "Built and verified $app"
