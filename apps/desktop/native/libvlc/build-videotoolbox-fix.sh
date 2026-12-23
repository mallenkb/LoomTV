#!/bin/bash
set -euo pipefail

# Build a separate patched runtime. Never mutate the input runtime or library.
# Usage: bash build-videotoolbox-fix.sh SOURCE_TAR_XZ INPUT_VLC_APP OUTPUT_VLC_APP
[[ $# == 3 ]] || { echo 'Expected source archive, input VLC.app, and new output VLC.app.' >&2; exit 2; }
archive=$1
input=$2
output=$3
# The plugin is built for the architecture the shell runs as. On Apple silicon,
# run this script under `arch -x86_64` to build the Intel plugin with Rosetta.
host_arch=$(uname -m)
[[ $(uname -s) == Darwin && ( $host_arch == arm64 || $host_arch == x86_64 ) ]] || { echo 'This build supports macOS arm64 and x86_64 only.' >&2; exit 2; }
[[ -f "$archive" && -d "$input" && ! -e "$output" ]] || { echo 'Input files must exist and the output must be new.' >&2; exit 2; }
version=$(/usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' "$input/Contents/Info.plist")
[[ "$version" == 3.0.23 ]] || { echo 'The input runtime must be VLC 3.0.23.' >&2; exit 2; }
runtime_archs=$(lipo -archs "$input/Contents/MacOS/lib/libvlccore.dylib")
[[ " $runtime_archs " == *" $host_arch "* ]] || { echo "The input runtime ($runtime_archs) does not contain $host_arch. Run under arch -$host_arch or supply a matching VLC.app." >&2; exit 2; }
expected=e891cae6aa3ccda69bf94173d5105cbc55c7a7d9b1d21b9b21666e69eff3e7e0
actual=$(shasum -a 256 "$archive" | cut -d ' ' -f 1)
[[ "$actual" == "$expected" ]] || { echo 'Expected the official VLC 3.0.23 source archive.' >&2; exit 2; }
script_dir=$(cd "$(dirname "$0")" && pwd)
build_dir=$(mktemp -d /tmp/loomtv-vlc-vt.XXXXXX)
trap 'rm -rf "$build_dir"' EXIT
tar -xf "$archive" -C "$build_dir"
source_dir="$build_dir/vlc-3.0.23"
(
  cd "$source_dir"
  ./configure --disable-plugins --disable-nls --disable-lua --disable-qt \
    --disable-macosx --disable-skins2 --disable-dbus --disable-avcodec \
    --disable-swscale --disable-a52 --disable-mad --disable-libgcrypt \
    --disable-xcb --disable-sout --disable-sparkle > "$build_dir/configure.log" 2>&1 \
    || { tail -20 "$build_dir/configure.log" >&2; exit 1; }
)
source "$script_dir/compile-videotoolbox.sh"
mkdir -p "$(dirname "$output")"
cp -cR "$input" "$output"
cp "$build_dir/libvideotoolbox_plugin.dylib" "$output/Contents/MacOS/plugins/libvideotoolbox_plugin.dylib"
# Sign the rebuilt library for local loading. Application packaging must sign
# the containing bundle after staging all native runtime files.
codesign --force --sign - "$output/Contents/MacOS/plugins/libvideotoolbox_plugin.dylib"
echo "Patched LibVLC runtime: $output"
