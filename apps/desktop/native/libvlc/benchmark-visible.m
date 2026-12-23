// Visible LibVLC comparison. Run via scripts/benchmark-vlc.py.
#import <IOSurface/IOSurface.h>
#import <Cocoa/Cocoa.h>
#import <QuartzCore/QuartzCore.h>
#include <dlfcn.h>
#include <sys/resource.h>
#include <time.h>
#import <objc/runtime.h>
#include <stdatomic.h>
static atomic_int draws;
typedef void (*Draw)(id, SEL, CGLContextObj, CGLPixelFormatObj, CFTimeInterval, const CVTimeStamp *);
static Draw orig;
static void countDraw(id obj, SEL sel, CGLContextObj ctx, CGLPixelFormatObj fmt, CFTimeInterval t,
                      const CVTimeStamp *ts) {
    orig(obj, sel, ctx, fmt, t, ts);
    atomic_fetch_add(&draws, 1);
}
static CGDirectDisplayID builtin;
static NSRect area;
static NSWindow *panel;
static BOOL locked(void) {
    NSDictionary *session = CFBridgingRelease(CGSessionCopyCurrentDictionary());
    return !session || [session[@"CGSSessionScreenIsLocked"] boolValue];
}
static BOOL awake(void) {
    return builtin && CGDisplayIsActive(builtin) && !CGDisplayIsAsleep(builtin) &&
           !CGDisplayIsInMirrorSet(builtin) && !locked();
}
static NSArray *obstacles(CGWindowID above) {
    NSArray *ws = CFBridgingRelease(CGWindowListCopyWindowInfo(
        (above ? kCGWindowListOptionOnScreenAboveWindow : kCGWindowListOptionOnScreenOnly) |
            kCGWindowListExcludeDesktopElements,
        above));
    if (!ws) {
        fprintf(stderr, "No window geometry available.\n");
        exit(4);
    }
    NSMutableArray *occupied = [NSMutableArray array];
    for (NSDictionary *w in ws) {
        if ([w[(id)kCGWindowAlpha] doubleValue] < 0.01 || [w[(id)kCGWindowLayer] intValue] < 0)
            continue;
        CGRect r;
        if (CGRectMakeWithDictionaryRepresentation((__bridge CFDictionaryRef)w[(id)kCGWindowBounds],
                                                   &r) &&
            !CGRectIsEmpty(r)) {
            r.origin.y = NSMaxY(NSScreen.screens.firstObject.frame) - CGRectGetMaxY(r);
            // The Dock may advertise a transparent screen-sized layer.
            // Keep the usable-frame boundary and AppKit occlusion checks.
            if ([w[(id)kCGWindowOwnerName] isEqualToString:@"Dock"] &&
                [w[(id)kCGWindowLayer] intValue] == 20 && NSEqualRects(r, CGDisplayBounds(builtin)) &&
                CGDisplayIsMain(builtin))
                continue;
            [occupied addObject:[NSValue valueWithRect:r]];
        }
    }
    return occupied;
}
static BOOL clearArea(NSRect r, NSArray *occupied) {
    for (NSValue *v in occupied)
        if (NSIntersectsRect(r, v.rectValue))
            return NO;
    return YES;
}
static BOOL choose(int argc, const char **argv) {
    for (NSScreen *screen in NSScreen.screens) {
        CGDirectDisplayID d = [screen.deviceDescription[@"NSScreenNumber"] unsignedIntValue];
        if (!CGDisplayIsBuiltin(d))
            continue;
        builtin = d;
        if (!awake()) {
            fprintf(stderr, "Built-in display must be awake, unlocked and unmirrored.\n");
            return NO;
        }
        NSRect usable = NSInsetRect(screen.visibleFrame, 4, 4);
        NSArray *blocked = obstacles(0);
        if (argc == 8) {
            area = NSMakeRect(atoi(argv[4]), atoi(argv[5]), atoi(argv[6]), atoi(argv[7]));
            return NSContainsRect(usable, area) && clearArea(area, blocked);
        }
        for (NSNumber *size in (getenv("LARGE_PANEL") ? @[ @1280, @960 ] : @[ @384 ])) {
            int w = size.intValue, h = w * 9 / 16;
            for (int y = ceil(NSMinY(usable)); y + h <= NSMaxY(usable); y += 8)
                for (int x = ceil(NSMinX(usable)); x + w <= NSMaxX(usable); x += 8) {
                    area = NSMakeRect(x, y, w, h);
                    if (clearArea(area, blocked)) {
                        printf("area=%d,%d,%d,%d scale=%.1f\n", x, y, w, h, screen.backingScaleFactor);
                        return YES;
                    }
                }
        }
    }
    fprintf(stderr, "No clear playback area on built-in screen.\n");
    return NO;
}
static void guard(void) {
    if (NSWorkspace.sharedWorkspace.frontmostApplication.processIdentifier == getpid())
        exit(6);
    if (!awake() || !(panel.occlusionState & NSWindowOcclusionStateVisible) ||
        [panel.screen.deviceDescription[@"NSScreenNumber"] unsignedIntValue] != builtin ||
        !NSEqualRects(panel.frame, area) || panel.isKeyWindow || panel.isMainWindow ||
        !clearArea(area, obstacles((CGWindowID)panel.windowNumber))) {
        fprintf(stderr, "Playback area unavailable. Discarding trial.\n");
        exit(4);
    }
}
static BOOL readyLayer(CALayer *l, BOOL direct) {
    if (!l || l.hidden || l.opacity == 0 || CGRectIsEmpty(l.bounds))
        return NO;
    if (direct && [l isKindOfClass:NSClassFromString(@"AVSampleBufferDisplayLayer")])
        return
            [[l valueForKey:@"readyForDisplay"] boolValue] && [[l valueForKey:@"status"] intValue] == 1;
    if (!direct && l.contents && CFGetTypeID((__bridge CFTypeRef)l.contents) == IOSurfaceGetTypeID())
        return YES;
    for (CALayer *sub in l.sublayers)
        if (readyLayer(sub, direct))
            return YES;
    return NO;
}

static double cpu(void) { return (double)clock() / CLOCKS_PER_SEC; }
typedef struct {
    int bytes;
    float rate;
    int demux;
    float bitrate;
    int corrupt, discontinuity, decoded, audio, displayed, lost, played, losta, sent, bytesSent;
    float outrate;
} Stats;
static int (*readStats)(void *, Stats *);
static void *mediaRef;

static double displayedAt;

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

static double nowSeconds(void) {
    static mach_timebase_info_data_t tb;
    if (!tb.denom)
        mach_timebase_info(&tb);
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
        if (gap > self.maxGap)
            self.maxGap = gap;
        if (gap > 16) {
            self.over16++;
            self.stalled += gap;
            fprintf(stderr, "  stall %.0f ms at t=%.2f s\n", gap, n - self.start);
        }
        if (gap > 50)
            self.over50++;
    }
    self.last = n;
    if (!self.start || n > self.windowEnd)
        return;
    if (!displayedAt) {
        Stats stats = {0};
        if (readStats(mediaRef, &stats) && stats.displayed > 0)
            displayedAt = (n - self.start) * 1000;
    }

    if (!(panel.occlusionState & NSWindowOcclusionStateVisible))
        exit(4);
}
@end

@interface BackgroundPanel : NSPanel
@end
@implementation BackgroundPanel
- (BOOL)canBecomeKeyWindow {
    return NO;
}
- (BOOL)canBecomeMainWindow {
    return NO;
}
@end
int main(int argc, const char **argv) {
    @autoreleasepool {
        if (argc == 1)
            return choose(argc, argv) ? 0 : 4;
        [NSApplication sharedApplication];
        [NSApp setActivationPolicy:NSApplicationActivationPolicyAccessory];
        [[NSNotificationCenter defaultCenter] addObserverForName:NSApplicationDidBecomeActiveNotification
                                                          object:NSApp
                                                           queue:nil
                                                      usingBlock:^(NSNotification *note) {
                                                        exit(6);
                                                      }];
        if (!choose(argc, argv))
            return 4;

        if (argc != 8)
            return 1;
        NSString *app = [NSString stringWithUTF8String:argv[1]];
        const char *mediaPath = argv[2];
        const double seconds = 5;
        BOOL stock = !strcmp(argv[3], "stock"), directPath = !getenv("LOOMTV_PROBE_COMPOSED");
        NSString *plugins = [app stringByAppendingPathComponent:@"Contents/MacOS/plugins"];
        setenv("VLC_PLUGIN_PATH", plugins.UTF8String, 1);
        NSString *lib = [app stringByAppendingPathComponent:@"Contents/MacOS/lib/libvlc.dylib"];
        dlopen([app stringByAppendingPathComponent:@"Contents/MacOS/lib/libvlccore.dylib"].UTF8String,
               RTLD_NOW | RTLD_GLOBAL);
        void *h = dlopen(lib.UTF8String, RTLD_NOW);
        if (!h) {
            fprintf(stderr, "dlopen: %s\n", dlerror());
            return 1;
        }
        // Load the same video output module in each host before timing, so
        // callback instrumentation does not race the first decoder startup.
        void *outputPlugin =
            dlopen([plugins stringByAppendingPathComponent:@"libcaopengllayer_plugin.dylib"].UTF8String,
                   RTLD_NOW);
        if (!outputPlugin) {
            fprintf(stderr, "vout: %s\n", dlerror());
            return 7;
        }
        if (stock) {
            Method draw = class_getInstanceMethod(
                NSClassFromString(@"VLCCAOpenGLLayer"),
                NSSelectorFromString(@"drawInCGLContext:pixelFormat:forLayerTime:displayTime:"));
            if (!draw)
                exit(7);
            orig = (Draw)method_getImplementation(draw);
            method_setImplementation(draw, (IMP)countDraw);
        }
        new_fn vlcNew = dlsym(h, "libvlc_new");
        media_new_fn mediaNew = dlsym(h, "libvlc_media_new_path");
        media_opt_fn mediaOpt = dlsym(h, "libvlc_media_add_option");
        player_new_fn playerNew = dlsym(h, "libvlc_media_player_new");
        player_media_fn setMedia = dlsym(h, "libvlc_media_player_set_media");
        player_ns_fn setNs = dlsym(h, "libvlc_media_player_set_nsobject");
        player_play_fn play = dlsym(h, "libvlc_media_player_play");
        player_void_fn stop = dlsym(h, "libvlc_media_player_stop");
        player_time_fn getTime = dlsym(h, "libvlc_media_player_get_time");
        NSPanel *window = [[BackgroundPanel alloc]
            initWithContentRect:area
                      styleMask:NSWindowStyleMaskBorderless | NSWindowStyleMaskNonactivatingPanel
                        backing:NSBackingStoreBuffered
                          defer:NO];
        window.contentView.wantsLayer = YES;
        NSView *host = [[NSView alloc] initWithFrame:window.contentView.bounds];
        host.wantsLayer = YES;
        host.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
        [window.contentView addSubview:host];
        panel = window;
        window.hidesOnDeactivate = NO;
        window.floatingPanel = NO;
        window.level = NSNormalWindowLevel;
        window.hasShadow = NO;
        window.ignoresMouseEvents = YES;
        window.collectionBehavior = NSWindowCollectionBehaviorTransient |
                                    NSWindowCollectionBehaviorIgnoresCycle |
                                    NSWindowCollectionBehaviorFullScreenNone;
        [window setFrameOrigin:area.origin];
        if (!NSEqualRects(area, window.frame) || !awake())
            return 4;
        [window orderBack:nil];

        const char *args[] = {"--quiet", "--no-audio"};
        void *inst = vlcNew(2, args);
        void *media = mediaNew(inst, mediaPath);
        mediaOpt(media, ":vout=macosx");
        mediaOpt(media, ":file-caching=150");
        readStats = dlsym(h, "libvlc_media_get_stats");

        mediaRef = media;
        void *player = playerNew(inst);
        setMedia(player, media);

        setNs(player, (__bridge void *)host);

        Meter *meter = [Meter new];
        NSTimer *timer = [NSTimer timerWithTimeInterval:0.005
                                                 target:meter
                                               selector:@selector(tick:)
                                               userInfo:nil
                                                repeats:YES];
        [[NSRunLoop mainRunLoop] addTimer:timer forMode:NSRunLoopCommonModes];

        dispatch_after(
            dispatch_time(DISPATCH_TIME_NOW, (int64_t)(0.5 * NSEC_PER_SEC)), dispatch_get_main_queue(),
            ^{
              guard();
              [[NSNotificationCenter defaultCenter]
                  addObserverForName:NSWindowDidChangeOcclusionStateNotification
                              object:window
                               queue:nil
                          usingBlock:^(NSNotification *note) {
                            guard();
                          }];
              [[NSNotificationCenter defaultCenter]
                  addObserverForName:NSApplicationDidChangeScreenParametersNotification
                              object:nil
                               queue:nil
                          usingBlock:^(NSNotification *note) {
                            exit(4);
                          }];
              [NSTimer scheduledTimerWithTimeInterval:1
                                              repeats:YES
                                                block:^(NSTimer *timer) {
                                                  guard();
                                                }];
              meter.start = nowSeconds();
              meter.windowStart = meter.start;
              meter.windowEnd = meter.start + seconds;
              __block double settledCPU = 0, settledStart = 0;
              __block Stats initial = {0};
              double startCPU = cpu();
              if (play(player) < 0)
                  exit(3);
              [NSTimer scheduledTimerWithTimeInterval:1
                                              repeats:NO
                                                block:^(NSTimer *timer) {
                                                  guard();
                                                  if (!displayedAt) {
                                                      fprintf(stderr, "No displayed frame after 1 s. "
                                                                      "Discarding cold start.\n");
                                                      exit(8);
                                                  }
                                                  atomic_store(&draws, 0);
                                                  readStats(media, &initial);
                                                  settledCPU = cpu();
                                                  settledStart = nowSeconds();
                                                }];
              [NSTimer
                  scheduledTimerWithTimeInterval:seconds
                                         repeats:NO
                                           block:^(NSTimer *timer) {
                                             double used = cpu() - startCPU;
                                             double steadyCPU = (cpu() - settledCPU) * 1000,
                                                    steadyElapsed = nowSeconds() - settledStart;
                                             int callbacks = atomic_load(&draws);
                                             guard();
                                             BOOL ready = stock ? callbacks > 0
                                                                : readyLayer(host.layer, directPath);
                                             printf("visible=1 stockDraws=%d layerReady=%d scale=%.1f\n",
                                                    callbacks, ready, window.backingScaleFactor);
                                             struct rusage r;
                                             getrusage(RUSAGE_SELF, &r);
                                             Stats stats = {0};
                                             readStats(media, &stats);
                                             printf("steadyCPU=%.3f steadyElapsed=%.4f "
                                                    "steadyDisplayed=%d\n",
                                                    steadyCPU, steadyElapsed,
                                                    stats.displayed - initial.displayed);
                                             void *vt =
                                                 dlopen([plugins stringByAppendingPathComponent:
                                                                     @"libvideotoolbox_plugin.dylib"]
                                                            .UTF8String,
                                                        RTLD_NOW | RTLD_NOLOAD);
                                             unsigned (*decoder)(void) =
                                                 vt ? dlsym(vt, "loom_vlc_vt_decoder") : NULL;
                                             void *vout =
                                                 dlopen([plugins stringByAppendingPathComponent:
                                                                     @"libcaopengllayer_plugin.dylib"]
                                                            .UTF8String,
                                                        RTLD_NOW | RTLD_NOLOAD);
                                             uint64_t (*frames)(void) =
                                                 vout ? dlsym(vout, "loom_vlc_presented_frames") : NULL;
                                             uint64_t (*missed)(void) =
                                                 vout ? dlsym(vout, "loom_vlc_missed_surfaces") : NULL;
                                             uint64_t (*direct)(void) =
                                                 vout ? dlsym(vout, "loom_vlc_direct_frames") : NULL;
                                             uint64_t (*late)(void) =
                                                 vout ? dlsym(vout, "loom_vlc_late_frames") : NULL;
                                             uint64_t (*pool)(void) =
                                                 vout ? dlsym(vout, "loom_vlc_surface_bytes") : NULL;
                                             uint64_t (*prep)(void) =
                                                 vout ? dlsym(vout, "loom_vlc_total_prepare_us") : NULL;
                                             if (late && pool && prep)
                                                 printf("late=%llu surfaceBytes=%llu prepareUs=%llu\n",
                                                        late(), pool(), prep());
                                             uint64_t (*fallback)(unsigned) =
                                                 vout ? dlsym(vout, "loom_vlc_fallback_count") : NULL;
                                             if (fallback) {
                                                 uint64_t composed = 0;
                                                 for (unsigned i = 0; i < 7; i++) {
                                                     uint64_t count = fallback(i);
                                                     composed += count;
                                                     printf("reason%u=%llu ", i, count);
                                                 }
                                                 printf("composed=%llu\n", composed);
                                             }
                                             uint64_t (*metal)(void) =
                                                 vout ? dlsym(vout, "loom_vlc_metal_frames") : NULL;
                                             uint64_t (*metalLate)(void) =
                                                 vout ? dlsym(vout, "loom_vlc_metal_late") : NULL;
                                             if (metal && metalLate)
                                                 printf("metal=%llu metalLate=%llu\n", metal(), metalLate());
                                             if (direct)
                                                 printf("direct=%lld\n", (long long)direct());
                                             printf("METRICS cpu=%.2f rss=%.2f first=%.2f decoded=%d "
                                                    "displayed=%d dropped=%d vt=%d hw=%d submitted=%lld "
                                                    "missed=%lld time=%lld elapsed=%.3f\n",
                                                    used * 1000, r.ru_maxrss / 1048576., displayedAt,
                                                    stats.decoded, stats.displayed, stats.lost,
                                                    vt != NULL, decoder ? (int)decoder() : -1,
                                                    frames ? (long long)frames() : -1,
                                                    missed ? (long long)missed() : -1,
                                                    (long long)getTime(player),
                                                    nowSeconds() - meter.start);
                                             fprintf(stdout,
                                                     "RESULT stalls>16ms=%d stalls>50ms=%d max=%.0fms "
                                                     "total=%.0fms\n",
                                                     meter.over16, meter.over50, meter.maxGap,
                                                     meter.stalled);
                                             double closeStart = nowSeconds();
                                             meter.start = 0;
                                             stop(player);
                                             fprintf(stdout, "stop took %.0f ms\n",
                                                     (nowSeconds() - closeStart) * 1000);
                                             fflush(stdout);
                                             exit(0);
                                           }];
            });
        // Process occlusion events without NSApplication.run's launch and activation sequence.
        while (true)
            @autoreleasepool {
                NSEvent *event = [NSApp nextEventMatchingMask:NSEventMaskAny
                                                    untilDate:[NSDate dateWithTimeIntervalSinceNow:0.01]
                                                       inMode:NSDefaultRunLoopMode
                                                      dequeue:YES];
                if (event)
                    [NSApp sendEvent:event];
                if (NSApp.active) {
                    fprintf(stderr, "probe active, aborting\n");
                    exit(6);
                }
            }
    }
    return 0;
}
