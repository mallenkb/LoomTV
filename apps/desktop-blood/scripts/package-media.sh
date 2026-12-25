#!/bin/bash
# Use the desktop runtime checksums and cache. Stage in the build directory so
# packaging the Blood app never rewrites the Electron checkout's resources.
set -euo pipefail
app=$1
root=$(dirname "$app")/runtimes
mkdir -p "$root/scripts" "$root/native/libmpv"
cp ../desktop/native-runtimes.json "$root/"
cp ../desktop/scripts/{fetch-native-runtimes,file-digest,github-release-asset,libmpv-bridge,libvlc-plugins}.cjs "$root/scripts/"
cp -R ../desktop/native/libmpv/render-bridge "$root/native/libmpv/"
export LOOMTV_NATIVE_RUNTIME_ARCH=arm64 LOOMTV_NATIVE_RUNTIME_PLATFORM=darwin
for id in libmpv-darwin-arm64 ffmpeg-darwin-universal; do
  node "$root/scripts/fetch-native-runtimes.cjs" --required --runtime="$id"
done
resources="$app/Contents/Resources"
mv "$root/resources/mpv" "$resources/"
mv "$root/resources/ffmpeg" "$resources/"
cp ../desktop/resources/mpv/NOTICE.md "$resources/mpv/"
cp ../desktop/resources/ffmpeg/{NOTICE.md,COPYING.GPLv3.txt,runtime-provenance.json} "$resources/ffmpeg/"
