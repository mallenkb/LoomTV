#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")"

if [[ "$(uname -sm)" != "Darwin arm64" ]]; then
  echo "The Blood desktop client requires an Apple Silicon Mac." >&2
  exit 1
fi

version=0.0.22
sdk="$PWD/out/blood-$version"
mkdir -p out
stage=$(mktemp -d "$PWD/out/build.XXXXXXXX")
trap 'rm -rf "$stage"' EXIT

# Keep this pre-alpha toolchain local to this app. The archive includes the
# compiler's sysroot and must stay together when the binary is moved.
if [[ -z "${BLOOD_BIN:-}" ]]; then
  if [[ ! -x "$sdk/blood" ]]; then
    archive="blood-$version-macos-arm64.tar.gz"
    curl --fail --location --retry 3 --output "$stage/$archive" \
      "https://github.com/anomalyco/blood/releases/download/v$version/$archive"
    (cd "$stage" && echo "c25990eff1787df0a1be04a66173f5f46c32d0c9c90766ec3b28a70d6f17d5c4  $archive" | shasum -a 256 -c -)
    mkdir "$stage/sdk"
    tar -xzf "$stage/$archive" -C "$stage/sdk"
    mv "$stage/sdk" "$sdk"
  fi
  BLOOD_BIN="$sdk/blood"
fi

name="LoomTV Blood.app"
app="$stage/$name"
mkdir -p "$app/Contents/MacOS" "$app/Contents/Resources"
mkdir -p native/mpv-headers/mpv
cp ../desktop/native/libmpv/render-bridge/include/mpv/*.h native/mpv-headers/mpv/
"$BLOOD_BIN" pkg fetch
"$BLOOD_BIN" build loom.main --opt 1 -o "$app/Contents/MacOS/LoomTV"
cp Info.plist "$app/Contents/"
cp ../desktop/resources/icon.icns "$app/Contents/Resources/Loom.icns"
node scripts/server-package.mjs "$app"
bash scripts/package-media.sh "$app"
codesign --force --sign - "$app"
if [[ -e "out/$name" ]]; then mv "out/$name" "$stage/previous.app"; fi
mv "$app" out/
printf 'Built %s/out/%s\n' "$PWD" "$name"
