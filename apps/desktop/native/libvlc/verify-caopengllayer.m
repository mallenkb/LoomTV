// Measures AppKit main-thread stalls while LibVLC opens and plays a file into
// a layer-backed child NSView (the same shape as Loom's native host).
// The window stays off every display and never takes focus; audio is off.
// Usage: verify-caopengllayer VLC.app media seconds [open|resize|pause]
// Set PROBE_SHOT=/absolute/out.png to save the window contents at the end.
// Run `sample <pid> 5 1` beside it: the unpatched plugin shows
// CAOpenGLLayer_timer_callback -> update_timer on the main thread.
#import <Cocoa/Cocoa.h>
#import <QuartzCore/QuartzCore.h>
#include <dlfcn.h>
#include <mach/mach_time.h>

typedef void *(*new_fn)(int, const char *const *);
typedef void *(*media_new_fn)(void *, const char *);
typedef void (*media_opt_fn)(void *, const char *);
typedef void *(*player_new_fn)(void *);
typedef void (*player_media_fn)(void *, void *);
typedef void (*player_ns_fn)(void *, void *);
typedef int (*player_play_fn)(void *);
typedef void (*player_void_fn)(void *);
typedef int64_t (*player_time_fn)(void *);
typedef void (*player_pause_fn)(void *, int);

static double nowSeconds(void) {
  static mach_timebase_info_data_t tb;
  if (!tb.denom) mach_timebase_info(&tb);
  return (double)mach_absolute_time() * tb.numer / tb.denom / 1e9;
}

@interface Meter : NSObject
@property double last;
@property double start;
@property double maxGap;
@property int over16;
@property int over50;
@property double stalled;
@property double windowStart;
@property double windowEnd;
@end
@implementation Meter
- (void)tick:(NSTimer *)t {
  double n = nowSeconds();
  double gap = (n - self.last) * 1000.0 - 5.0;
  if (self.last > 0 && n >= self.windowStart && n <= self.windowEnd) {
    if (gap > self.maxGap) self.maxGap = gap;
    if (gap > 16) { self.over16++; self.stalled += gap; fprintf(stderr, "  stall %.0f ms at t=%.2f s\n", gap, n - self.start); }
    if (gap > 50) self.over50++;
  }
  self.last = n;
}
@end

int main(int argc, const char **argv) {
  @autoreleasepool {
    if (argc < 4) { fprintf(stderr, "usage: verify-caopengllayer VLC.app media seconds [script]\n"); return 2; }
    NSString *app = [NSString stringWithUTF8String:argv[1]];
    const char *mediaPath = argv[2];
    double seconds = atof(argv[3]);
    const char *script = argc > 4 ? argv[4] : "open";
    NSString *plugins = [app stringByAppendingPathComponent:@"Contents/MacOS/plugins"];
    setenv("VLC_PLUGIN_PATH", plugins.UTF8String, 1);
    NSString *lib = [app stringByAppendingPathComponent:@"Contents/MacOS/lib/libvlc.dylib"];
    dlopen([app stringByAppendingPathComponent:@"Contents/MacOS/lib/libvlccore.dylib"].UTF8String, RTLD_NOW | RTLD_GLOBAL);
    void *h = dlopen(lib.UTF8String, RTLD_NOW);
    if (!h) { fprintf(stderr, "dlopen: %s\n", dlerror()); return 1; }
    new_fn vlcNew = dlsym(h, "libvlc_new");
    media_new_fn mediaNew = dlsym(h, "libvlc_media_new_path");
    media_opt_fn mediaOpt = dlsym(h, "libvlc_media_add_option");
    player_new_fn playerNew = dlsym(h, "libvlc_media_player_new");
    player_media_fn setMedia = dlsym(h, "libvlc_media_player_set_media");
    player_ns_fn setNs = dlsym(h, "libvlc_media_player_set_nsobject");
    player_play_fn play = dlsym(h, "libvlc_media_player_play");
    player_void_fn stop = dlsym(h, "libvlc_media_player_stop");
    player_time_fn getTime = dlsym(h, "libvlc_media_player_get_time");
    player_pause_fn setPause = dlsym(h, "libvlc_media_player_set_pause");

    [NSApplication sharedApplication];
    [NSApp setActivationPolicy:NSApplicationActivationPolicyAccessory];
    NSWindow *window = [[NSWindow alloc] initWithContentRect:NSMakeRect(-30000, -30000, 1280, 720)
      styleMask:NSWindowStyleMaskBorderless backing:NSBackingStoreBuffered defer:NO];
    window.contentView.wantsLayer = YES;
    NSView *host = [[NSView alloc] initWithFrame:window.contentView.bounds];
    host.wantsLayer = YES;
    host.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
    [window.contentView addSubview:host];
    // Never take focus or come forward: order the window behind everything.
    // Keep the test invisible: off every screen, fully transparent, no mouse,
    // never part of window cycling or Spaces switching.
    window.alphaValue = 1.0; // off every display, so nothing is visible
    window.ignoresMouseEvents = YES;
    window.collectionBehavior = NSWindowCollectionBehaviorTransient | NSWindowCollectionBehaviorIgnoresCycle | NSWindowCollectionBehaviorFullScreenNone;
    [window setFrameOrigin:NSMakePoint(-30000, -30000)];
    [window orderBack:nil];

    const char *args[] = { "--quiet", "--no-audio" };
    void *inst = vlcNew(2, args);
    void *media = mediaNew(inst, mediaPath);
    mediaOpt(media, ":vout=macosx");
    mediaOpt(media, ":start-time=600");
    void *player = playerNew(inst);
    setMedia(player, media);
    setNs(player, (__bridge void *)host);

    Meter *meter = [Meter new];
    NSTimer *timer = [NSTimer timerWithTimeInterval:0.005 target:meter selector:@selector(tick:) userInfo:nil repeats:YES];
    [[NSRunLoop mainRunLoop] addTimer:timer forMode:NSRunLoopCommonModes];

    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(0.5 * NSEC_PER_SEC)), dispatch_get_main_queue(), ^{
      meter.start = nowSeconds();
      meter.windowStart = meter.start;
      meter.windowEnd = meter.start + seconds;
      fprintf(stderr, "occlusion visible=%d\n", (int)((window.occlusionState & NSWindowOcclusionStateVisible) != 0));
      play(player);
      if (strcmp(script, "resize") == 0 || strcmp(script, "pause") == 0) {
        for (int i = 0; i < 6; i++) {
          dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)((3.0 + i * 0.6) * NSEC_PER_SEC)), dispatch_get_main_queue(), ^{
            if (strcmp(script, "resize") == 0) {
              NSRect f = window.frame; f.origin = NSMakePoint(-30000, -30000); f.size.width = (i % 2) ? 1280 : 1600; f.size.height = (i % 2) ? 760 : 940;
              [window setFrame:f display:NO];
            } else {
              setPause(player, i % 2 == 0);
            }
          });
        }
      }
      dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(seconds * NSEC_PER_SEC)), dispatch_get_main_queue(), ^{
        fprintf(stderr, "time=%lld ms\n", (long long)getTime(player));
        const char *shot = getenv("PROBE_SHOT");
        if (shot) {
          typedef CGImageRef (*capture_fn)(CGRect, uint32_t, uint32_t, uint32_t);
          capture_fn capture = (capture_fn)dlsym(RTLD_DEFAULT, "CGWindowListCreateImage");
          CGImageRef image = capture ? capture(CGRectNull, 1 << 3, (uint32_t)window.windowNumber, 1 << 0) : NULL;
          if (image) {
            NSBitmapImageRep *rep = [[NSBitmapImageRep alloc] initWithCGImage:image];
            [[rep representationUsingType:NSBitmapImageFileTypePNG properties:@{}] writeToFile:[NSString stringWithUTF8String:shot] atomically:YES];
            fprintf(stderr, "shot %zux%zu\n", CGImageGetWidth(image), CGImageGetHeight(image));
          } else fprintf(stderr, "shot failed\n");
        }
        fprintf(stdout, "RESULT stalls>16ms=%d stalls>50ms=%d max=%.0fms total=%.0fms\n",
                meter.over16, meter.over50, meter.maxGap, meter.stalled);
        double closeStart = nowSeconds();
        stop(player);
        fprintf(stdout, "stop took %.0f ms\n", (nowSeconds() - closeStart) * 1000);
        fflush(stdout);
        exit(0);
      });
    });
    [NSApp run];
  }
  return 0;
}
