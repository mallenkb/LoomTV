#!/bin/bash
set -euo pipefail

# Build a separate patched runtime. Never mutate the input runtime or library.
# Usage: bash build-caopengllayer-fix.sh SOURCE_TAR_XZ INPUT_VLC_APP OUTPUT_VLC_APP
# INPUT_VLC_APP may already carry the VideoToolbox fix; only the
# caopengllayer video output plugin is replaced.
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
build_dir=$(mktemp -d /tmp/loomtv-vlc-cagl.XXXXXX)
trap 'rm -rf "$build_dir"' EXIT
tar -xf "$archive" -C "$build_dir"
source_dir="$build_dir/vlc-3.0.23"
patch -d "$source_dir" -p1 < "$script_dir/caopengllayer-iosurface-present.patch"
(
  cd "$source_dir"
  ./configure --disable-plugins --disable-nls --disable-lua --disable-qt \
    --disable-macosx --disable-skins2 --disable-dbus --disable-avcodec \
    --disable-swscale --disable-a52 --disable-mad --disable-libgcrypt \
    --disable-xcb --disable-sout --disable-sparkle > "$build_dir/configure.log" 2>&1 \
    || { tail -20 "$build_dir/configure.log" >&2; exit 1; }
)
objects=()
# Upstream builds the plugin from these sources with -DHAVE_GL_CORE_SYMBOLS
# (modules/video_output/Makefile.am). The plugin uses manual retain/release.
# libcompat supplies strverscmp, which macOS lacks.
for source in modules/video_output/caopengllayer.m modules/codec/vt_utils.c modules/video_output/opengl/vout_helper.c \
  modules/video_output/opengl/fragment_shaders.c modules/video_output/opengl/converter_sw.c \
  compat/strverscmp.c; do
  object="$build_dir/$(basename "${source%.*}").o"
  clang -arch "$host_arch" -c -O2 -fPIC -mmacosx-version-min=11.0 -DHAVE_CONFIG_H -D__PLUGIN__ \
    -DHAVE_GL_CORE_SYMBOLS -DGL_SILENCE_DEPRECATION '-DMODULE_STRING="caopengllayer"' \
    -I"$script_dir" -I"$source_dir" -I"$source_dir/include" -I"$source_dir/modules" \
    "$source_dir/$source" -o "$object"
  objects+=("$object")
done
clang -arch "$host_arch" -dynamiclib -mmacosx-version-min=11.0 "${objects[@]}" \
  -L"$input/Contents/MacOS/lib" -lvlccore -framework Foundation -framework Cocoa \
  -install_name @rpath/libcaopengllayer_plugin.dylib -Wl,-rpath,@loader_path/../lib \
  -framework QuartzCore -framework Metal -framework OpenGL -framework IOSurface -framework AVFoundation -framework CoreVideo -framework CoreMedia -framework IOKit -liconv \
  -o "$build_dir/libcaopengllayer_plugin.dylib"
mkdir -p "$(dirname "$output")"
cp -cR "$input" "$output"
cp "$build_dir/libcaopengllayer_plugin.dylib" "$output/Contents/MacOS/plugins/libcaopengllayer_plugin.dylib"
# Sign the rebuilt library for local loading. Application packaging must sign
# the containing bundle after staging all native runtime files.
codesign --force --sign - "$output/Contents/MacOS/plugins/libcaopengllayer_plugin.dylib"
# The normal packaging path configures the pinned source once per architecture.
# Keep the standalone command available for comparing the output plugin alone.
if [[ "${LOOMTV_BUILD_VLC_PLUGINS:-0}" == 1 ]]; then
  source "$script_dir/compile-videotoolbox.sh"
  runtime="$output/Contents/MacOS"
  install -m 755 "$build_dir/libvideotoolbox_plugin.dylib" "$runtime/plugins/"
  codesign --force --sign - "$runtime/plugins/libvideotoolbox_plugin.dylib"
  clang -arch "$host_arch" -O2 -mmacosx-version-min=11.0 -dynamiclib \
    -I"$source_dir/include" "$script_dir/player-events.c" -L"$input/Contents/MacOS/lib" -lvlc \
    -install_name @rpath/loom_vlc_events.dylib -Wl,-rpath,@loader_path \
    -o "$runtime/lib/loom_vlc_events.dylib"
  codesign --force --sign - "$runtime/lib/loom_vlc_events.dylib"
fi
echo "Patched LibVLC runtime: $output"
