import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const nativeDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'native', 'libvlc');
const read = (name: string) => fs.readFileSync(path.join(nativeDir, name), 'utf8');

test('the caopengllayer patch only touches the video output plugin', () => {
  const patch = read('caopengllayer-iosurface-present.patch');
  const targets = [...patch.matchAll(/^\+\+\+ b\/(\S+)$/gm)].map((match) => match[1]);
  assert.deepEqual(targets, ['modules/video_output/caopengllayer.m']);
});

test('the patched vout presents IOSurfaces instead of drawing through CAOpenGLLayer', () => {
  const patch = read('caopengllayer-iosurface-present.patch');
  const added = patch.split('\n').filter((line) => line.startsWith('+') && !line.startsWith('+++')).join('\n');
  const removed = patch.split('\n').filter((line) => line.startsWith('-') && !line.startsWith('---')).join('\n');
  // The main thread must not share a lock with the GL draw again.
  assert.match(removed, /@interface VLCCAOpenGLLayer : CAOpenGLLayer/);
  assert.match(added, /@interface VLCCAOpenGLLayer : CALayer/);
  assert.match(removed, /drawInCGLContext/);
  assert.doesNotMatch(added, /drawInCGLContext|setAsynchronous|CGLFlushDrawable/);
  assert.match(added, /CGLTexImageIOSurface2D/);
  assert.match(added, /IOSurfaceIsInUse/);
  assert.match(added, /setDisableActions:YES/);
});

test('direct video submission preserves the composed path and VLC timing', () => {
  const patch = read('caopengllayer-iosurface-present.patch');
  const added = patch.split('\n').filter((line) => line.startsWith('+')).join('\n');
  assert.match(added, /i_chroma != VLC_CODEC_CVPX_NV12/);
  assert.match(added, /subpicture && subpicture->p_region/);
  assert.match(added, /src->transfer != TRANSFER_FUNC_BT709/);
  assert.match(added, /kCMSampleAttachmentKey_DisplayImmediately/);
  assert.match(added, /if \(direct\)[\s\S]+else if [^{]+vlc_gl_MakeCurrent[\s\S]+AcquireSurfaceSlot/);
  assert.match(added, /flushAndRemoveImage/);
  assert.match(added, /loom_vlc_direct_frames/);
});

test('skipping texture uploads keeps a safe transition back to the GL renderer', () => {
  const patch = read('caopengllayer-iosurface-present.patch');
  assert.match(patch, /!ready && vlc_gl_MakeCurrent/);
  assert.match(patch, /!sys->deferred \|\| PrepareGL/);
  assert.match(patch, /cvpxpic_attach\(wrapper, cvpxpic_get_ref\(pic\)\)/);
  assert.match(patch, /!CanOverlay\(subpicture\)/);
  assert.match(patch, /\+\+count > MAX_CAPTIONS/);
  assert.match(patch, /h > budget \/ p->p\[0\]\.i_pitch/);
  assert.match(patch, /updateCaption:NULL/);
  assert.match(patch, /TrimSurfacePool[\s\S]+IOSurfaceIsInUse[\s\S]+ReleaseSurfaceSlot/);
  for (const symbol of ['late_frames', 'total_prepare_us', 'surface_bytes', 'device_gpu_percent']) {
    assert.ok(patch.includes('loom_vlc_' + symbol));
  }
});

test('direct playback bounds queue pressure and keeps the fallback counters separate', () => {
  const patch = read('caopengllayer-iosurface-present.patch');
  assert.match(patch, /readyForMoreMediaData[\s\S]+_queueGraceUsed = NO[\s\S]+FB_QUEUE[\s\S]+_queueGraceUsed = YES/);
  assert.match(patch, /if \(presented\)[\s\S]+presentSurface:presented[\s\S]+atomic_fetch_add_explicit\(&fallbacks\[reason\]/);
  assert.match(patch, /loom_vlc_fallback_count/);
});

test('direct HDR requires tagged P010 and keeps the VideoToolbox buffer alive', () => {
  const patch = read('caopengllayer-iosurface-present.patch');
  assert.match(patch, /VLC_CODEC_CVPX_P010/);
  assert.match(patch, /!ten \|\| src->primaries != COLOR_PRIMARIES_BT2020 \|\| src->space != COLOR_SPACE_BT2020/);
  assert.match(patch, /value && !CFEqual\(value, values\[i\]\)/);
  assert.match(patch, /CVPixelBufferCreateWithIOSurface/);
  assert.match(patch, /CVBufferSetAttachment\(wrapped, CFSTR\("LoomSourceBuffer"\), buffer, kCVAttachmentMode_ShouldNotPropagate/);
  assert.match(patch, /CVImageBufferGetCleanRect/);
  assert.match(patch, /_viewport.masksToBounds = YES/);
});

test('both runtime patch builds pin the same official VLC source archive', () => {
  const checksum = (script: string) => read(script).match(/^expected=([0-9a-f]{64})$/m)?.[1];
  const videotoolbox = checksum('build-videotoolbox-fix.sh');
  assert.ok(videotoolbox);
  assert.equal(checksum('build-caopengllayer-fix.sh'), videotoolbox);
});

test('the caopengllayer build rebuilds only that plugin and signs it', () => {
  const script = read('build-caopengllayer-fix.sh');
  assert.match(script, /patch -d "\$source_dir" -p1 < "\$script_dir\/caopengllayer-iosurface-present\.patch"/);
  assert.match(script, /-DHAVE_GL_CORE_SYMBOLS/);
  const copies = [...script.matchAll(/^cp "\$build_dir\/(\S+)" /gm)].map((match) => match[1]);
  assert.deepEqual(copies, ['libcaopengllayer_plugin.dylib']);
  assert.match(script, /codesign --force --sign - "\$output\/Contents\/MacOS\/plugins\/libcaopengllayer_plugin\.dylib"/);
  // The input runtime is copied, never modified in place.
  assert.match(script, /! -e "\$output"/);
});
