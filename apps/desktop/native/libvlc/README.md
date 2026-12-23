# 4K HEVC VideoToolbox fix

The bundled VLC 3.0.23 decoder opens a VideoToolbox session from nonempty HEVC `hvcC` data. The supplied 3840 × 2160 Main 10 file has a 23-byte `hvcC` header with zero parameter-set arrays; its VPS, SPS, and PPS arrive in video packets. VideoToolbox rejects the incomplete header with status `-4`, and VLC falls back to software decoding.

The patch waits for those packet parameter sets and builds a complete `hvcC` record only when both conditions hold:

- The longer visible dimension is at least 3840 pixels and the shorter dimension exceeds 1440 pixels, regardless of orientation.
- The source `hvcC` header has zero parameter-set arrays.

For every other input, including 1080p and 2560 × 1440 video, the original VLC conditions remain intact. This changes neither the source file nor playback resolution, bit depth, frame rate, engine order, or idle initialization.

The change is confined to VLC's existing VideoToolbox plugin. Its source comes from the [official VLC 3.0.23 archive](https://download.videolan.org/pub/videolan/vlc/3.0.23/). The build script checks that archive's SHA-256, applies the patch to a temporary source tree, builds the plugin, and places it in a copy of the supplied VLC runtime. Run the script under `arch -x86_64` on Apple silicon to build the Intel plugin into the Intel runtime.

```sh
bash apps/desktop/native/libvlc/build-videotoolbox-fix.sh \
  /absolute/vlc-3.0.23.tar.xz \
  /absolute/original/VLC.app \
  /absolute/patched/VLC.app

rustc --edition=2021 apps/desktop/native/libvlc/verify-videotoolbox.rs \
  -o /tmp/verify-videotoolbox
/tmp/verify-videotoolbox /absolute/patched/VLC.app /absolute/4k-video.mkv 30

clang -std=c11 -Wall -Wextra -Werror \
  apps/desktop/native/libvlc/test-videotoolbox-4k-gate.c \
  -o /tmp/verify-videotoolbox-4k-gate
/tmp/verify-videotoolbox-4k-gate
```

The probe requires VideoToolbox and counts displayed and lost pictures with dummy video output. It does not measure the desktop application's total memory. Compare its output and decoder logs with the unmodified plugin, then check 1080p and 1440p fixtures to confirm their original decoder behavior. The containing application needs signing after the plugin is staged.

# Video output main-thread fix

Loom's `:vout=macosx` option resolves to VLC's `caopengllayer` video output. Upstream draws each frame from the vout thread through a `CAOpenGLLayer`. `-[CAOpenGLLayer _display]` registers a new IOSurface with the window server for every frame (`CAImageQueueCommit` → `register_buffer`, a blocking `mach_msg` round trip) and holds the layer's lock while it waits. AppKit's main-thread `CAOpenGLLayer_timer_callback` → `update_timer` takes the same lock. In Loom's window the main thread blocked about 170 ms every 0.23 s for the first 3 s after opening a 1080p HEVC title.

The macOS plugin submits progressive VideoToolbox NV12 and P010 buffers
to `AVSampleBufferDisplayLayer` when the source uses square pixels and
supported color and geometry. VLC schedules each frame. The plugin
prepares the SDR format before the presentation deadline, skips OpenGL
uploads and reuses matching format descriptions. If the display queue
reports backpressure, the plugin allows one more sample until readiness
returns. Continued pressure sends the current picture to OpenGL without
blocking VLC. A failed display layer is flushed before another attempt.

For 10-bit PQ and HLG the source must declare BT.2020 primaries and matrix.
When VideoToolbox omits color tags, the plugin uses the same IOSurface
with a separate pixel buffer carrying the confirmed source metadata.
It retains the original buffer until macOS releases the wrapper. Missing
source information or conflicting tags keep wide-gamut playback on OpenGL.

A masked layer applies VLC's source crop and scales the visible rectangle
to fit the window. Up to four bounded straight-alpha RGBA subtitle regions
share an 8 MiB bitmap budget. The renderer copies only changed bitmaps.

On Apple Silicon, progressive BT.709 NV12 frames that require geometry
changes or additional RGBA regions can use Metal. The shader samples both
VideoToolbox planes and applies rotation, placement, scaling and caption
blending in one render pass. It uses up to three IOSurfaces and accepts up
to 32 bounded regions totaling 16 MiB. The renderer creates the device and
pipelines on first use and releases idle targets after 1.5 seconds.
Set `LOOMTV_VLC_METAL=0` to disable it before launching the app. Intel
builds require `LOOMTV_VLC_METAL=1` to enable the new path.

If the GPU has not finished at VLC's deadline, OpenGL draws the same
picture. Four consecutive missed deadlines suspend Metal for a second.
OpenGL also handles unsupported crops, color spaces, subtitle formats,
interlacing and software frames. The converter retains a separate wrapper around
the NV12 or P010 buffer so it can release the VLC picture even if the next
frame uses the direct path.

The OpenGL path uses a pool of up to four IOSurfaces. It trims old
sizes after resizing settles and releases unused targets when direct
playback resumes. It never reuses a surface still held by the compositor.
The diagnostics panel reports direct presentation share, preparation and
submission time, allocated surface bytes and long gaps between submissions.
Each successful Metal or OpenGL submission counts once under its first
fallback reason. The Metal count is a subset of those submissions. A Metal
deadline miss can still lead to a successful OpenGL submission. A missed surface counts separately. Direct submission measures the
path into the compositor and cannot confirm physical display of each frame.
A long gap exceeds 1.5 frame periods (65 ms if the rate is unknown) and is
shorter than 250 ms. Pauses and seeks can affect this count. The optional
GPU percentage is the busiest device's utilization across all applications.

The build script checks the official archive's SHA-256, patches a temporary source tree, and rebuilds only `libcaopengllayer_plugin.dylib` into a copy of the input runtime. The input may already carry the VideoToolbox fix. Run it under `arch -x86_64` for the Intel runtime.

```sh
bash apps/desktop/native/libvlc/build-caopengllayer-fix.sh \
  /absolute/vlc-3.0.23.tar.xz \
  /absolute/original/VLC.app \
  /absolute/patched/VLC.app

clang -fobjc-arc -framework Cocoa -framework QuartzCore \
  apps/desktop/native/libvlc/verify-caopengllayer.m -o /tmp/verify-caopengllayer
PROBE_SHOT=/tmp/cagl.png /tmp/verify-caopengllayer /absolute/patched/VLC.app /absolute/1080p.mkv 5 resize
```

The probe plays with audio off in a window that stays off every display and never takes focus. It reports main-thread stalls over 16 ms and can save the window contents to check orientation and letterboxing. Run `sample <pid> 5 1` beside it. The unmodified plugin shows `update_timer` waiting in `_os_unfair_lock_lock_slow` on the main thread and `register_buffer` on the vout thread. The patched plugin shows neither.

Measured on 2026-12-08 in the dev app on Apple silicon (macOS 27.3), opening the same 1080p HEVC episode six times per runtime. With the unmodified plugin, five of six opens had 12 to 14 main-thread stalls of 155 to 201 ms, about 2 s of blocking per open. The first open after launch had one 95 ms stall. `sample` put 1,270 of 2,422 main-thread samples in `update_timer`. With the patched plugin there were no `update_timer` samples. Main-thread busy time over the same 4 s fell from 1,339 to 424 samples. Four of six opens had a single 76 to 158 ms stall at about 0.1 s, which both runtimes show. The other two had extra stalls of up to 364 ms, which the samples put in AppKit's own Core Animation commits waiting on the window server.

## Building the bundled macOS runtime

The desktop startup and packaging hooks run `scripts/fetch-native-runtimes.cjs`.
On macOS it downloads the pinned VLC 3.0.23 source once, verifies its SHA-256,
and builds the two plugins and `lib/loom_vlc_events.dylib` together.
It uses the current architecture in development and the configured targets
for packaging. Building Intel binaries on Apple silicon requires Rosetta.
To prepare both architectures from the desktop directory, run
`LOOMTV_NATIVE_RUNTIME_ARCH=arm64,x64 node scripts/fetch-native-runtimes.cjs --required`.

The source archive shares the native runtime cache. Each build checks the
source fingerprint, base libraries and installed plugin hashes before deciding
whether to compile. A failed optional build keeps the existing runtime. A
required packaging build stops if compilation fails. Explicit source overrides
supply their own plugins. The signing hook regenerates the host plugin cache.

Each video output resets the process-wide counters on open. Submission time
covers submission to AVFoundation or the compositor transaction, including
any OpenGL draw. Metal encoding happens in the preparation interval. Neither
counter measures GPU execution or physical scanout. If all surfaces are busy, the plugin skips the presentation
and increments the missed-surface counter. It keeps the last frame visible.


## Visible playback comparison

On macOS, use three trusted VLC 3.0.23 application bundles with matching
LibVLC binaries. Use local SDR HEVC clips at 24 fps, each at least six
seconds long. The command creates a new output directory. It never moves
existing windows. Leave a clear area on the built-in display for the entire
run. The default panel is 384 × 216 points. With `--large`, the runner looks
for 1280 × 720 or 960 × 540 points.

```sh
python3 scripts/benchmark-vlc.py --stock "$STOCK" --before "$BEFORE" --after "$AFTER" \
  --hd "$HD" --uhd "$UHD" --out out/benchmarks/visible-run
python3 scripts/benchmark-vlc.py --check out/benchmarks/visible-run/samples.json
```

The three builds rotate through three trials each per resolution. The
runner checks visibility, counts stock OpenGL draws, checks AVFoundation
readiness and requires a full four-second steady interval after startup.
For supported clips, add `--require-direct` to the run or check command to
reject any composed or missed submission in the updated build. Leave this
off for clips that intentionally exercise the fallback path.

For a Metal comparison, supply the same patched bundle as `--before` and
`--after` and pass `--compare-metal`. Use rotated SDR BT.709 NV12 clips.
The runner disables Metal for the baseline, enables it for the comparison,
checks for visible IOSurface contents and requires at least 84 Metal
submissions in each updated trial. Direct submissions invalidate this mode.
The stock bundle must still be distinct.

The runner rejects interrupted runs and reports increased drops, missed surfaces
or main-thread delays over 16 ms. The default tolerance for median CPU,
peak resident memory and first VLC output is 15% relative to the previous
build. Use `--limit-percent` to change this noise allowance. The stock
measurements provide a separate reference. These are native process
measurements and exclude Electron and WindowServer. The first positive
VLC picture count is an estimate of startup latency.
