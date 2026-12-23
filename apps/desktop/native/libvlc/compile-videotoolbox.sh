# Shared by the standalone VideoToolbox build and the combined download
# pipeline. Both callers have already verified and configured VLC 3.0.23.
patch -d "$source_dir" -p1 < "$script_dir/videotoolbox-hevc-parameter-sets.patch"
cp "$script_dir/videotoolbox-4k-gate.h" "$source_dir/modules/codec/videotoolbox-4k-gate.h"
objects=()
for source in codec/vt_utils.c codec/videotoolbox.m codec/hxxx_helper.c \
  packetizer/hxxx_nal.c packetizer/hxxx_sei.c packetizer/h264_slice.c \
  packetizer/h264_nal.c packetizer/hevc_nal.c video_chroma/copy.c; do
  object="$build_dir/$(basename "${source%.*}").o"
  clang -arch "$host_arch" -c -O2 -fPIC -mmacosx-version-min=11.0 -DHAVE_CONFIG_H -D__PLUGIN__ \
    '-DMODULE_STRING="videotoolbox"' -I"$source_dir" -I"$source_dir/include" \
    -I"$source_dir/modules" "$source_dir/modules/$source" -o "$object"
  objects+=("$object")
done
clang -arch "$host_arch" -dynamiclib -mmacosx-version-min=11.0 "${objects[@]}" \
  -L"$input/Contents/MacOS/lib" -lvlccore -framework Foundation \
  -install_name @rpath/libvideotoolbox_plugin.dylib -Wl,-rpath,@loader_path/../lib \
  -framework VideoToolbox -framework CoreMedia -framework CoreVideo -liconv \
  -o "$build_dir/libvideotoolbox_plugin.dylib"
