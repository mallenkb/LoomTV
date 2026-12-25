#!/bin/bash
# Run only as a background staging check. Never request signing credentials.
set -euo pipefail
cd "$(dirname "$0")/.."
stage=$(mktemp -d "${TMPDIR:-/tmp}/loom-updates.XXXXXXXX")
trap 'rm -rf "$stage"' EXIT
app="$stage/LoomTV Blood.app"
mkdir -p "$app/Contents/MacOS" "$app/Contents/Resources"
cp Info.plist "$app/Contents/"
xcrun clang -std=c23 -Wall -Werror -fobjc-arc -framework AppKit tests/update-mac.m -o "$app/Contents/MacOS/LoomTV"
export LOOMTV_BLOOD_BUILD=12 LOOMTV_BLOOD_VERSION=1.0.1
if LOOMTV_SPARKLE_PUBLIC_KEY=invalid bash scripts/package-updates.sh "$app" "$stage/bad" >/dev/null 2>&1; then exit 1; fi
export LOOMTV_SPARKLE_PUBLIC_KEY
LOOMTV_SPARKLE_PUBLIC_KEY=$(node -p 'Buffer.alloc(32,9).toString("base64")')
bash scripts/package-updates.sh "$app" "$stage/updates"
test "$(plutil -extract CFBundleVersion raw "$app/Contents/Info.plist")" = 12
codesign --force --sign - "$app" >/dev/null 2>&1
codesign --verify --deep --strict "$app"
HOME="$stage" "$app/Contents/MacOS/LoomTV"
echo 'Verified the staged updater, feed restrictions, disabled background checks and headless guard.'
