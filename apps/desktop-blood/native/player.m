// Use the same threaded OpenGL renderer and dynamically loaded libmpv API as the
// Electron client. The Blood app owns its window, transport and playback state.
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wdeprecated-declarations"
#import "../../desktop/native/libmpv/render-bridge/bridge.m"
#include "player-backdrops.h"
#include "player-tray.h"
#pragma clang diagnostic pop
#import <Foundation/Foundation.h>
#import <MediaPlayer/MediaPlayer.h>
#import <QuartzCore/CALayer.h>
#import <IOKit/pwr_mgt/IOPMLib.h>
#include <errno.h>
#include <fcntl.h>
#include <string.h>
#include <sys/socket.h>
#include <unistd.h>
#include "player-service.h"

static void *embedded;
static NSView *surface;
static NSTask *child;
static BOOL serviceEngine;
static NSTask *streamProbe;
static NSDictionary *pendingStream;
static double probeDeadline;

static void cancelStreamProbe(void) {
    if (streamProbe.running) [streamProbe terminate];
    streamProbe = nil;
    pendingStream = nil;
}
static int channel = -1;
static char input[65536];
static size_t used;

uint64_t loom_player_write(const uint8_t *bytes, size_t count);

// Scope all commands to our current video. The token also invalidates callbacks
// still queued when the user switches files or quits playback.
static NSObject *mediaSession;
static uint64_t skipBack = 10, skipForward = 15, resumeRewind = 3;
static BOOL sessionPaused, sessionSeekable;

void loom_player_intervals(uint64_t back, uint64_t forward, uint64_t rewind) {
    skipBack = back;
    skipForward = forward;
    resumeRewind = rewind;
}
static NSMutableArray<NSArray *> *mediaHandlers;
static IOPMAssertionID displayAssertion = kIOPMNullAssertionID;

static void keepDisplayAwake(BOOL playing) {
    if (playing && displayAssertion == kIOPMNullAssertionID) {
        IOPMAssertionCreateWithName(kIOPMAssertionTypePreventUserIdleDisplaySleep, kIOPMAssertionLevelOn,
                                    CFSTR("LoomTV video playback"), &displayAssertion);
    } else if (!playing && displayAssertion != kIOPMNullAssertionID) {
        IOPMAssertionRelease(displayAssertion);
        displayAssertion = kIOPMNullAssertionID;
    }
}

static void addMediaCommand(MPRemoteCommand *command, NSArray *args) {
    NSObject *session = mediaSession;
    id token = [command addTargetWithHandler:^MPRemoteCommandHandlerStatus(MPRemoteCommandEvent *event) {
        NSArray *message = args;
        if ([event isKindOfClass:MPChangePlaybackPositionCommandEvent.class]) {
            double seconds = ((MPChangePlaybackPositionCommandEvent *)event).positionTime;
            if (!isfinite(seconds) || seconds < 0) return MPRemoteCommandHandlerStatusCommandFailed;
            message = @[@"seek", @(seconds), @"absolute+exact"];
        }
        if (!message) return MPRemoteCommandHandlerStatusCommandFailed;
        dispatch_async(dispatch_get_main_queue(), ^{
            if (mediaSession != session) return;
            MPRemoteCommandCenter *center = MPRemoteCommandCenter.sharedCommandCenter;
            if (sessionPaused && sessionSeekable && resumeRewind &&
                (command == center.playCommand || command == center.togglePlayPauseCommand)) {
                NSArray *seek = @[@"seek", @(-(int64_t)resumeRewind), @"relative+exact"];
                NSMutableData *data = [[NSJSONSerialization dataWithJSONObject:@{@"command":seek} options:0 error:NULL] mutableCopy];
                [data appendBytes:"\n" length:1];
                if (data) loom_player_write(data.bytes, data.length);
                sessionPaused = NO;
            }
            NSData *json = [NSJSONSerialization dataWithJSONObject:@{@"command":message} options:0 error:NULL];
            if (!json) return;
            NSMutableData *frame = [json mutableCopy];
            [frame appendBytes:"\n" length:1];
            loom_player_write(frame.bytes, frame.length);
        });
        return MPRemoteCommandHandlerStatusSuccess;
    }];
    NSArray *intervals = [command isKindOfClass:MPSkipIntervalCommand.class]
        ? ((MPSkipIntervalCommand *)command).preferredIntervals : nil;
    [mediaHandlers addObject:@[command, token, @(command.enabled), intervals ?: @[]]];
    command.enabled = YES;
}

static void beginMediaSession(void) {
    mediaSession = [NSObject new];
    mediaHandlers = [NSMutableArray array];
    MPRemoteCommandCenter *center = MPRemoteCommandCenter.sharedCommandCenter;
    addMediaCommand(center.playCommand, @[@"set_property", @"pause", @NO]);
    addMediaCommand(center.pauseCommand, @[@"set_property", @"pause", @YES]);
    addMediaCommand(center.togglePlayPauseCommand, @[@"cycle", @"pause"]);
    addMediaCommand(center.stopCommand, @[@"stop"]);
    addMediaCommand(center.skipBackwardCommand, @[@"seek", @(-(int64_t)skipBack), @"relative+exact"]);
    addMediaCommand(center.skipForwardCommand, @[@"seek", @(skipForward), @"relative+exact"]);
    center.skipBackwardCommand.preferredIntervals = @[@(skipBack)];
    center.skipForwardCommand.preferredIntervals = @[@(skipForward)];
    addMediaCommand(center.changePlaybackPositionCommand, nil);
}

// This interface accepts only numeric playback state. File paths, stream URLs,
// artwork and library metadata stay out of system Now Playing.
void loom_player_publish(uint64_t paused, uint64_t position, uint64_t duration, uint64_t percent) {
    if (!embedded && channel < 0) return;
    keepDisplayAwake(!paused);
    static double lastUpdate, lastPosition, lastRate;
    static uint64_t lastDuration;
    double now = NSProcessInfo.processInfo.systemUptime;
    double rate = paused ? 0 : (double)percent / 100;
    sessionPaused = paused != 0;
    sessionSeekable = duration > 0;
    if (!mediaSession) beginMediaSession();
    else if (lastRate == rate && lastDuration == duration &&
             fabs(lastPosition + (now - lastUpdate) * rate - position) < 1.5) return;
    lastUpdate = now;
    lastPosition = position;
    lastRate = rate;
    lastDuration = duration;
    MPRemoteCommandCenter *commands = MPRemoteCommandCenter.sharedCommandCenter;
    commands.changePlaybackPositionCommand.enabled = duration > 0;
    commands.skipBackwardCommand.enabled = duration > 0;
    commands.skipForwardCommand.enabled = duration > 0;
    MPNowPlayingInfoCenter *center = MPNowPlayingInfoCenter.defaultCenter;
    NSMutableDictionary *info = [@{
        MPMediaItemPropertyTitle: @"LoomTV",
        MPNowPlayingInfoPropertyMediaType: @(MPNowPlayingInfoMediaTypeVideo),
        MPNowPlayingInfoPropertyElapsedPlaybackTime: @(position),
        MPNowPlayingInfoPropertyPlaybackRate: @(rate)
    } mutableCopy];
    if (duration) info[MPMediaItemPropertyPlaybackDuration] = @(duration);
    center.nowPlayingInfo = info;
    center.playbackState = paused ? MPNowPlayingPlaybackStatePaused : MPNowPlayingPlaybackStatePlaying;
}

static void endMediaSession(void) {
    keepDisplayAwake(NO);
    if (!mediaSession) return;
    mediaSession = nil;
    for (NSArray *entry in mediaHandlers) {
        MPRemoteCommand *command = entry[0];
        [command removeTarget:entry[1]];
        command.enabled = [entry[2] boolValue];
        if ([command isKindOfClass:MPSkipIntervalCommand.class]) {
            ((MPSkipIntervalCommand *)command).preferredIntervals = entry[3];
        }
    }
    mediaHandlers = nil;
    MPNowPlayingInfoCenter *center = MPNowPlayingInfoCenter.defaultCenter;
    center.playbackState = MPNowPlayingPlaybackStateStopped;
    center.nowPlayingInfo = nil;
}

static void restoreVideoWindow(void);

void loom_player_close(void) {
    serviceEngine = NO;
    cancelStreamProbe();
    loomSetTrayBlur(nil, 0, 0);
    endMediaSession();
    restoreVideoWindow();
    if (embedded) {
        void *engine = embedded;
        embedded = NULL;
        [surface removeFromSuperview];
        surface = nil;
        // Destroy detaches the renderer on the UI thread and waits for the
        // decoder on a worker thread. The window can redraw immediately.
        dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
            loom_mpv_destroy(engine);
        });
    }
    // Closing the private client tells mpv to quit, including on parent exit.
    if (channel >= 0) close(channel);
    channel = -1;
    child = nil;
    used = 0;
}

static NSString *mpvPath(void) {
    NSString *override = NSProcessInfo.processInfo.environment[@"LOOMTV_MPV_PATH"];
    NSArray *paths = override.length ? @[override] : @[
        [(NSBundle.mainBundle.resourcePath ?: @"") stringByAppendingPathComponent:@"mpv/bin/mpv"],
        @"/opt/homebrew/bin/mpv", @"/usr/local/bin/mpv", @"/Applications/mpv.app/Contents/MacOS/mpv"
    ];
    for (NSString *path in paths) {
        if (path.isAbsolutePath && [NSFileManager.defaultManager isExecutableFileAtPath:path]) return path;
    }
    return nil;
}

static NSWindow *loomWindow(void) {
    for (NSWindow *window in NSApp.windows) {
        if (window.visible && [window.title isEqualToString:@"LoomTV"]) return window;
    }
    return nil;
}

// Allow clicks on the movie to reach the Blood view directly beneath it.
@interface LoomMovieSurface : NSView
@property(nonatomic) NSTimeInterval lastInput;
@property(nonatomic) NSTimeInterval openedAt;
@property(nonatomic) NSPoint lastPointer;
@property(nonatomic) NSPoint lastClick;
@property(nonatomic) BOOL pointerInside;
@property(nonatomic) NSUInteger controlMode;
@property(nonatomic) NSTimeInterval overlayDeadline;
@property(nonatomic) BOOL fitPending;
@property(nonatomic) BOOL classicControls;
@property(nonatomic) NSRect originalFrame;
@property(nonatomic) NSRect fittedFrame;
@end
@implementation LoomMovieSurface
- (NSView *)hitTest:(NSPoint)point { return nil; }
@end

// Change only the active, visible player window. Never activate a
// window or leave fullscreen, and never move the window to a different display.
static BOOL canFitVideo(NSWindow *window) {
    return NSThread.isMainThread && NSApp.active && window.isKeyWindow && window.visible &&
        window.isOnActiveSpace && window.screen && !window.miniaturized && !window.zoomed &&
        (window.occlusionState & NSWindowOcclusionStateVisible) && !window.inLiveResize &&
        !window.attachedSheet && !(window.styleMask & NSWindowStyleMaskFullScreen);
}

static void restoreVideoWindow(void) {
    LoomMovieSurface *video = (LoomMovieSurface *)surface;
    if (!video || !NSThread.isMainThread || NSIsEmptyRect(video.fittedFrame)) return;
    NSWindow *window = video.window;
    if (canFitVideo(window) && NSEqualRects(window.frame, video.fittedFrame) &&
        NSContainsRect(window.screen.visibleFrame, video.originalFrame)) {
        [window setFrame:video.originalFrame display:YES animate:NO];
    }
}

// Preserve Blood's minimum usable layout. Skip ratios that cannot fit safely.
static NSRect fittedVideoFrame(NSRect frame, NSRect area, NSSize content, NSSize minimum, CGFloat ratio) {
    if (!isfinite(ratio) || ratio < 0.1 || ratio > 10 || NSIsEmptyRect(area)) return NSZeroRect;
    CGFloat borderX = MAX(0, frame.size.width - content.width);
    CGFloat borderY = MAX(0, frame.size.height - content.height);
    CGFloat minWidth = MAX(minimum.width - borderX, (minimum.height - borderY) * ratio);
    CGFloat maxWidth = MIN(area.size.width - borderX, (area.size.height - borderY) * ratio);
    if (minWidth > maxWidth || maxWidth <= 0) return NSZeroRect;
    CGFloat width = MIN(MAX(content.width, minWidth), maxWidth);
    CGFloat w = round(width) + borderX, h = round(width / ratio) + borderY;
    CGFloat x = MAX(NSMinX(area), MIN(NSMaxX(area) - w, round(NSMidX(frame) - w / 2)));
    CGFloat y = MAX(NSMinY(area), MIN(NSMaxY(area) - h, round(NSMidY(frame) - h / 2)));
    return NSMakeRect(x, y, w, h);
}

static void fitVideoWindow(NSDictionary *params) {
    LoomMovieSurface *video = (LoomMovieSurface *)surface;
    if (!NSThread.isMainThread || !video.fitPending || ![params isKindOfClass:NSDictionary.class]) return;
    if (![params[@"dw"] isKindOfClass:NSNumber.class] || ![params[@"dh"] isKindOfClass:NSNumber.class]) return;
    CGFloat dw = [params[@"dw"] doubleValue], dh = [params[@"dh"] doubleValue];
    if (!(dw > 0 && dh > 0)) return;
    NSInteger rotation = [params[@"rotate"] isKindOfClass:NSNumber.class] ? [params[@"rotate"] integerValue] : 0;
    video.fitPending = NO;
    NSWindow *window = video.window;
    if (!canFitVideo(window) || !NSEqualRects(window.frame, video.originalFrame)) return;
    NSSize minimum = window.minSize;
    NSSize content = window.contentView.bounds.size;
    minimum.width = MAX(minimum.width, 920 + MAX(0, window.frame.size.width - content.width));
    minimum.height = MAX(minimum.height, 640 + MAX(0, window.frame.size.height - content.height));
    NSRect target = fittedVideoFrame(window.frame, window.screen.visibleFrame, content,
                                    minimum, rotation % 180 == 0 ? dw / dh : dh / dw);
    if (NSIsEmptyRect(target) || NSEqualRects(target, window.frame)) return;
    [window setFrame:target display:YES animate:NO];
    video.fittedFrame = window.frame;
}

// Mode 0 is the compact bar, 1 expands settings and 2 fills the content view.
static NSRect videoRect(NSView *root, NSUInteger mode, BOOL classic) {
    if (mode == 2) return root.bounds;
    NSRect rect = root.bounds;
    CGFloat top = (root.window.styleMask & NSWindowStyleMaskFullScreen) ? 142 : 138;
    CGFloat bottom = classic ? 140 : 110;
    if (mode == 1) rect.size.width = MAX(1, rect.size.width - 360);
    rect.size.height = MAX(1, rect.size.height - top - bottom);
    rect.origin.y += root.isFlipped ? top : bottom;
    return rect;
}

// Blood mounts a transparent Metal view above a hosted NSView when it has
// overlay paint. Use the whole viewport there. Retain the inset fallback for
// hosts without this plane, including an overlay lost during a display change.
static CALayer *controlOverlay(LoomMovieSurface *video) {
    NSView *root = video.superview;
    BOOL above = NO;
    for (NSView *sibling in root.subviews) {
        if (sibling == video) { above = YES; continue; }
        if (!above || sibling.hidden || sibling.alphaValue == 0) continue;
        CALayer *layer = sibling.layer;
        if ([layer isKindOfClass:NSClassFromString(@"CAMetalLayer")] && !layer.opaque &&
            NSContainsRect(sibling.frame, NSInsetRect(root.bounds, 1, 1))) return layer;
    }
    return nil;
}

void loom_player_tray_blur(uint64_t width, uint64_t radius) {
    if (!NSThread.isMainThread) return;
    CALayer *overlay = radius && surface ? controlOverlay((LoomMovieSurface *)surface) : nil;
    loomSetTrayBlur(overlay, width / 1000.0, radius / 1000.0);
}

static void syncVideoFrame(LoomMovieSurface *video, NSTimeInterval now) {
    NSView *root = video.superview;
    if (!root) return;
    BOOL hidden = video.controlMode == 2;
    // The overlay is released when idle. Give the next Blood frame time to
    // mount it again without shrinking and stretching the picture on motion.
    if (hidden || controlOverlay(video)) video.overlayDeadline = now + 0.35;
    NSRect target = (hidden || now < video.overlayDeadline)
        ? root.bounds : videoRect(root, video.controlMode, video.classicControls);
    if (!NSEqualRects(video.frame, target)) video.frame = target;
}

// Blood's button message has no coordinates. Compare surface taps locally,
// exposing just the five-point proximity decision to the playback state.
uint64_t loom_player_nearby_click(void) {
    if (!embedded || !surface || !NSThread.isMainThread) return 0;
    LoomMovieSurface *view = (LoomMovieSurface *)surface;
    NSWindow *window = view.window;
    if (!window.isKeyWindow) return 0;
    NSPoint point = [view convertPoint:window.mouseLocationOutsideOfEventStream fromView:nil];
    if (!NSPointInRect(point, view.bounds)) return 0;
    NSPoint first = view.lastClick;
    view.lastClick = point;
    return hypot(point.x - first.x, point.y - first.y) <= 5.0;
}

uint64_t loom_player_fullscreen(void) {
    return embedded && surface && NSThread.isMainThread &&
        (surface.window.styleMask & NSWindowStyleMaskFullScreen) != 0;
}

// Include key and scroll events without a bound player action. Never inspect
// key contents or count pointer motion as an answer to a still-watching prompt.
uint64_t loom_player_viewer_input(void) {
    if (!embedded || !surface || !NSThread.isMainThread) return 0;
    LoomMovieSurface *view = (LoomMovieSurface *)surface;
    NSEvent *event = NSApp.currentEvent;
    if (!view.window.isKeyWindow || event.window != view.window || event.timestamp <= view.openedAt) return 0;
    return event.type == NSEventTypeKeyDown || event.type == NSEventTypeScrollWheel ||
           event.type == NSEventTypeLeftMouseDown || event.type == NSEventTypeRightMouseDown ||
           event.type == NSEventTypeOtherMouseDown;
}

// Only sample the active player window. No global event monitor, cursor changes,
// timer or input data survives this surface. Pointer sampling covers events
// consumed by Blood before an AppKit responder sees them.
uint64_t loom_player_idle_ms(uint64_t hold) {
    if (!embedded || !surface || !NSThread.isMainThread) return 0;
    LoomMovieSurface *view = (LoomMovieSurface *)surface;
    NSWindow *window = view.window;
    NSTimeInterval now = NSProcessInfo.processInfo.systemUptime;
    syncVideoFrame(view, now);
    if (hold || !window.isKeyWindow || !(window.occlusionState & NSWindowOcclusionStateVisible) ||
        window.inLiveResize || NSWorkspace.sharedWorkspace.voiceOverEnabled ||
        NSWorkspace.sharedWorkspace.accessibilityDisplayShouldReduceMotion) {
        view.lastInput = now;
        view.pointerInside = NO;
        return 0;
    }
    NSView *root = view.superview;
    NSPoint point = [root convertPoint:window.mouseLocationOutsideOfEventStream fromView:nil];
    BOOL inside = NSPointInRect(point, root.bounds);
    if (view.lastInput == 0 || (inside && (!view.pointerInside || !NSEqualPoints(point, view.lastPointer)))) {
        view.lastInput = now;
    }
    if (inside) view.lastPointer = point;
    view.pointerInside = inside;

    NSEvent *event = NSApp.currentEvent;
    if (event.window == window) {
        switch (event.type) {
            case NSEventTypeLeftMouseDown:
            case NSEventTypeLeftMouseDragged:
                // Never remove a slider while the user is scrubbing.
                view.lastInput = now;
                break;
            case NSEventTypeLeftMouseUp:
            case NSEventTypeRightMouseDown:
            case NSEventTypeScrollWheel:
            case NSEventTypeKeyDown:
            case NSEventTypeKeyUp:
                view.lastInput = MAX(view.lastInput, MIN(now, event.timestamp));
                break;
            default: break;
        }
    }
    return (uint64_t)(MAX(0, now - view.lastInput) * 1000);
}

static BOOL configureNetworkPlayback(LMEngine *core) {
    const char *settings[][2] = {
        {"options/access-references", "no"}, {"options/autoload-files", "no"},
        {"options/tls-verify", "yes"}, {"options/load-unsafe-playlists", "no"}
    };
    for (size_t i = 0; i < sizeof settings / sizeof settings[0]; ++i) {
        if (core->api.mpv_set_property_string(core->player, settings[i][0], settings[i][1]) < 0) return NO;
    }
    return YES;
}

static BOOL attachVideo(BOOL network) {
    NSView *root = loomWindow().contentView;
    if (!root || !NSThread.isMainThread) return NO;
    NSString *override = NSProcessInfo.processInfo.environment[@"LOOMTV_LIBMPV_PATH"];
    NSArray *paths = override.length ? @[override] : @[
        [(NSBundle.mainBundle.resourcePath ?: @"") stringByAppendingPathComponent:@"mpv/lib/libmpv.dylib"],
        @"/opt/homebrew/lib/libmpv.dylib", @"/usr/local/lib/libmpv.dylib"
    ];
    char reason[512];
    for (NSString *path in paths) {
        if (!path.absolutePath || ![NSFileManager.defaultManager fileExistsAtPath:path]) continue;
        embedded = loom_mpv_create(path.fileSystemRepresentation, reason, sizeof reason);
        if (embedded) break;
    }
    if (!embedded) return NO;
    LMEngine *core = (__bridge LMEngine *)embedded;
    if (network) {
        if (!configureNetworkPlayback(core)) {
            loom_player_close();
            return NO;
        }
    }
    LoomMovieSurface *video = [[LoomMovieSurface alloc] initWithFrame:root.bounds];
    video.openedAt = NSProcessInfo.processInfo.systemUptime;
    video.overlayDeadline = video.openedAt + 0.35;
    surface = video;
    surface.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
    [root addSubview:surface positioned:NSWindowAbove relativeTo:nil];
    if (loom_mpv_attach(embedded, (__bridge void *)surface, reason, sizeof reason) < 0) {
        loom_player_close();
        return NO;
    }
    LMView *view = core->view;
    LoomBackdrops *backdrops = [LoomBackdrops new];
    dispatch_sync(view->renderQueue, ^{ view.subtitleBlur = backdrops; });
    return YES;
}

// Control backdrops in window points: [x, y, width, height, radius, blur, opacity].
static BOOL setBackdrops(LMEngine *core, NSArray *shapes) {
    if (![shapes isKindOfClass:NSArray.class] || shapes.count > LOOM_BACKDROP_LIMIT) return NO;
    for (NSArray *shape in shapes) {
        if (![shape isKindOfClass:NSArray.class] || shape.count != 7) return NO;
        for (NSNumber *value in shape) {
            if (![value isKindOfClass:NSNumber.class] || !isfinite(value.doubleValue) || fabs(value.doubleValue) > 100000) return NO;
        }
        if ([shape[2] doubleValue] <= 0 || [shape[3] doubleValue] <= 0 || [shape[4] doubleValue] < 0 ||
            ([shape[5] doubleValue] != 12 && [shape[5] doubleValue] != 24) ||
            [shape[6] doubleValue] < 0 || [shape[6] doubleValue] > 1) return NO;
    }
    LMView *view = core->view;
    if (!view || ![view.subtitleBlur isKindOfClass:LoomBackdrops.class]) return NO;
    LoomBackdrops *backdrops = (LoomBackdrops *)view.subtitleBlur;
    backdrops.pointWidth = surface.superview.bounds.size.width;
    dispatch_async(view->renderQueue, ^{ [backdrops setBackdrops:shapes]; });
    [view scheduleRender:YES];
    return YES;
}

uint64_t loom_player_url(const uint8_t *bytes, size_t size) {
    if (!size || size > 8192 || memchr(bytes, 0, size)) return 0;
    NSString *text = [[NSString alloc] initWithBytes:bytes length:size encoding:NSUTF8StringEncoding];
    if (!text || [text containsString:@"\\"] || [text containsString:@"#"] ||
        [text rangeOfCharacterFromSet:NSCharacterSet.whitespaceAndNewlineCharacterSet].location != NSNotFound ||
        [text rangeOfCharacterFromSet:NSCharacterSet.controlCharacterSet].location != NSNotFound) return 0;
    NSURLComponents *url = [NSURLComponents componentsWithString:text];
    return [url.scheme.lowercaseString isEqual:@"https"] && url.host.length && !url.user && !url.password && url.URL != nil;
}

uint64_t loom_player_open(uint64_t network) {
    loom_player_close();
    if (network == 2) {
        if (attachVideo(YES)) { serviceEngine = YES; return 3; }
        loom_player_close();
        return 2;
    }
    if (!NSProcessInfo.processInfo.environment[@"LOOMTV_MPV_PATH"].length && attachVideo(network != 0)) return 3;
    NSString *path = mpvPath();
    if (!path) return 1;
    int pair[2];
    if (socketpair(AF_UNIX, SOCK_STREAM, 0, pair)) return 2;
    channel = pair[0];
    NSFileHandle *peer = [[NSFileHandle alloc] initWithFileDescriptor:pair[1] closeOnDealloc:YES];
    int enabled = 1;
    if (fcntl(channel, F_SETFD, FD_CLOEXEC) == -1 ||
        setsockopt(channel, SOL_SOCKET, SO_NOSIGPIPE, &enabled, sizeof enabled)) {
        loom_player_close();
        return 2;
    }
    child = [NSTask new];
    child.executableURL = [NSURL fileURLWithPath:path];
    child.standardInput = peer;
    child.standardOutput = child.standardError = NSFileHandle.fileHandleWithNullDevice;
    child.arguments = @[@"--no-config", @"--no-terminal", @"--no-input-terminal",
                        @"--no-ytdl", @"--no-load-scripts", @"--idle=once", @"--sub-auto=no",
                        @"--no-input-media-keys", @"--force-media-title=LoomTV", @"--stop-screensaver=no",
                        @"--input-ipc-client=fd://0", @"--title=LoomTV"];
    if (network) {
        child.arguments = [child.arguments arrayByAddingObjectsFromArray:@[
            @"--no-access-references", @"--no-autoload-files", @"--tls-verify=yes", @"--no-load-unsafe-playlists"
        ]];
    }
    BOOL started = [child launchAndReturnError:NULL];
    [peer closeFile];
    if (!started) {
        loom_player_close();
        return 2;
    }
    return 0;
}

// A selected HLS playlist needs references for its media segments. Limit
// that exception to the HLS demuxer, with no file or cleartext URL schemes.
static BOOL isHTTPSPlaylist(NSString *source) {
    if (![source isKindOfClass:NSString.class] ||
        !loom_player_url((const uint8_t *)source.UTF8String, [source lengthOfBytesUsingEncoding:NSUTF8StringEncoding])) return NO;
    NSURLComponents *url = [NSURLComponents componentsWithString:source];
    return [url.path.pathExtension.lowercaseString isEqualToString:@"m3u8"];
}

static BOOL configureHLSPlayback(LMEngine *core) {
    const char *settings[][2] = {
        {"options/demuxer", "lavf"}, {"options/demuxer-lavf-format", "hls"},
        {"options/demuxer-lavf-o", "protocol_whitelist=[https,tls,tcp,crypto]"},
        {"options/access-references", "yes"}
    };
    for (size_t i = 0; i < sizeof settings / sizeof settings[0]; ++i) {
        if (core->api.mpv_set_property_string(core->player, settings[i][0], settings[i][1]) < 0) return NO;
    }
    return YES;
}

// Only probe an explicit loadfile with an ambiguous format. Node runs the
// same pinned HTTPS fetch used by playlist imports, without a local server.
static BOOL needsStreamProbe(NSString *source) {
    if (![source isKindOfClass:NSString.class] || ![source.lowercaseString hasPrefix:@"https://"]) return NO;
    NSString *ext = [NSURLComponents componentsWithString:source].path.pathExtension.lowercaseString;
    return ![@[@"m3u8", @"mp4", @"m4v", @"mkv", @"webm", @"ts", @"m2ts", @"mov", @"avi",
               @"mpeg", @"mpg", @"mp3", @"m4a", @"aac", @"flac", @"ogg", @"wav"] containsObject:ext ?: @""];
}

static BOOL startStreamProbe(NSDictionary *message) {
    NSString *source = message[@"command"][1];
    NSData *bytes = [source dataUsingEncoding:NSUTF8StringEncoding];
    if (!loom_player_url(bytes.bytes, bytes.length)) return NO;
    NSBundle *bundle = NSBundle.mainBundle;
    NSURL *worker = [bundle.resourceURL URLByAppendingPathComponent:@"Server/workers/stream-format.mjs"];
    if (![NSFileManager.defaultManager isReadableFileAtPath:worker.path]) return NO;
    NSTask *task = [NSTask new];
    task.executableURL = [bundle.bundleURL URLByAppendingPathComponent:@"Contents/Helpers/loom-node"];
    task.arguments = @[@"--no-warnings", worker.path];
    task.environment = @{@"PATH": @"/usr/bin:/bin"};
    task.standardOutput = task.standardError = NSFileHandle.fileHandleWithNullDevice;
    NSPipe *input = [NSPipe pipe];
    task.standardInput = input;
    if (![task launchAndReturnError:NULL]) return NO;
    streamProbe = task;
    pendingStream = message;
    probeDeadline = NSProcessInfo.processInfo.systemUptime + 5.0;
    NSFileHandle *pipe = input.fileHandleForWriting;
    fcntl(pipe.fileDescriptor, F_SETNOSIGPIPE, 1);
    dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
        [pipe writeData:bytes error:NULL];
        [pipe closeAndReturnError:NULL];
    });
    return YES;
}

static BOOL forwardPlayerCommand(NSDictionary *message) {
    NSData *data = [NSJSONSerialization dataWithJSONObject:message[@"command"] options:0 error:NULL];
    NSString *cmd = [[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding];
    return cmd && loom_mpv_command(embedded, [message[@"request_id"] unsignedLongLongValue],
                                   cmd.UTF8String, NULL, 0) >= 0;
}

static BOOL finishStreamProbe(LMEngine *core, NSDictionary *message, int result) {
    // Only explicit results from stream-format.mjs authorize the load.
    if (result != 11 && result != 10) return NO;
    if (result == 10 && !configureHLSPlayback(core)) return NO;
    return forwardPlayerCommand(message);
}

// Both transports accept the same newline-delimited JSON messages from Blood.
static BOOL embeddedCommand(NSDictionary *message) {
    LMEngine *core = (__bridge LMEngine *)embedded;
    NSArray *args = message[@"command"];
    if (![args isKindOfClass:NSArray.class] || !args.count) return NO;
    if ([args[0] isEqual:@"loom-classic-controls"] && args.count == 1) {
        if (!surface || !NSThread.isMainThread) return NO;
        ((LoomMovieSurface *)surface).classicControls = YES;
        return YES;
    }
    if (args.count >= 2 && [args[0] isEqual:@"loadfile"]) {
        cancelStreamProbe();
        if (serviceEngine) {
            if (![args[1] isKindOfClass:NSString.class] || !setupServicePlayback(core, args[1])) return NO;
            return forwardPlayerCommand(@{@"command": @[@"loadfile", @"loomservice://selected"],
                                          @"request_id": message[@"request_id"] ?: @0});
        }
        if (needsStreamProbe(args[1])) return startStreamProbe(message);
        if (isHTTPSPlaylist(args[1]) && !configureHLSPlayback(core)) return NO;
    }
    if ([args[0] isEqual:@"stop"]) cancelStreamProbe();
    // The shared bridge accepts a restricted set of commands. Forward only
    // the two argument-free mpv frame gestures from the desktop controls.
    if (args.count == 1 && ([args[0] isEqual:@"frame-step"] || [args[0] isEqual:@"frame-back-step"])) {
        const char *cmd[] = { [args[0] UTF8String], NULL };
        return core->api.mpv_command_async(core->player, 0, cmd) >= 0;
    }
    if ([args[0] isEqual:@"loom-fit-video"] && args.count == 1) {
        LoomMovieSurface *video = (LoomMovieSurface *)surface;
        if (!NSThread.isMainThread || !canFitVideo(video.window)) return NO;
        video.originalFrame = video.window.frame;
        video.fitPending = YES;
        return YES;
    }
    if ([args[0] isEqual:@"loom-backdrops"] && args.count == 2) return setBackdrops(core, args[1]);
    if ([args[0] isEqual:@"loom-controls"] && args.count == 2) {
        NSView *root = surface.superview;
        if (!root || !NSThread.isMainThread || ![args[1] isKindOfClass:NSNumber.class]) return NO;
        NSUInteger mode = [args[1] unsignedIntegerValue];
        if (mode > 2) return NO;
        LoomMovieSurface *video = (LoomMovieSurface *)surface;
        video.controlMode = mode;
        syncVideoFrame(video, NSProcessInfo.processInfo.systemUptime);
        return YES;
    }
    if ([args[0] isEqual:@"observe_property"] && args.count == 3) {
        NSString *name = args[2];
        // The shared renderer already observes these properties.
        if ([@[@"time-pos", @"duration", @"pause", @"mute", @"track-list", @"speed"] containsObject:name]) return YES;
        return core->api.mpv_observe_property(core->player, 100 + [args[1] unsignedLongLongValue],
                                              name.UTF8String, MPV_FORMAT_NODE) >= 0;
    }
    if ([args[0] isEqual:@"cycle"] && args.count == 2) {
        if ([args[1] isEqual:@"fullscreen"]) {
            [surface.window toggleFullScreen:nil];
            return YES;
        }
        if (![@[@"pause", @"mute", @"sid", @"aid"] containsObject:args[1]]) return NO;
        const char *cmd[] = { "cycle", [args[1] UTF8String], NULL };
        return core->api.mpv_command_async(core->player, 0, cmd) >= 0;
    }
    return forwardPlayerCommand(message);
}

uint64_t loom_player_write(const uint8_t *bytes, size_t count) {
    if (embedded) {
        @autoreleasepool {
            while (count) {
                const uint8_t *end = memchr(bytes, '\n', count);
                if (!end) return 0;
                NSData *line = [NSData dataWithBytesNoCopy:(void *)bytes length:end - bytes freeWhenDone:NO];
                id msg = [NSJSONSerialization JSONObjectWithData:line options:0 error:NULL];
                if (![msg isKindOfClass:NSDictionary.class] || !embeddedCommand(msg)) return 0;
                count -= end - bytes + 1;
                bytes = end + 1;
            }
            return 1;
        }
    }
    if (channel < 0) return 0;
    if (send(channel, bytes, count, MSG_DONTWAIT) == (ssize_t)count) return 1;
    // Do not allow a truncated frame to run into the following command.
    loom_player_close();
    return 0;
}

// A complete line, zero while waiting, -1 on EOF, -2 on transport failure.
int64_t loom_player_read(uint8_t *out, size_t capacity) {
    if (embedded) {
        @autoreleasepool {
            LMEngine *core = (__bridge LMEngine *)embedded;
            if (streamProbe) {
                if (!streamProbe.running) {
                    int result = streamProbe.terminationReason == NSTaskTerminationReasonExit ? streamProbe.terminationStatus : -1;
                    NSDictionary *message = pendingStream;
                    cancelStreamProbe();
                    if (!finishStreamProbe(core, message, result)) return -2;
                } else if (NSProcessInfo.processInfo.systemUptime >= probeDeadline) {
                    cancelStreamProbe();
                    return -2;
                }
            }
            if (core->view && atomic_exchange(&core->view->renderError, 0) < 0) return -2;
            for (int i = 0; i < 128; ++i) {
                mpv_event *event = core->api.mpv_wait_event(core->player, 0);
                if (!event || event->event_id == MPV_EVENT_NONE) return 0;
                if (event->event_id == MPV_EVENT_SHUTDOWN) return -1;
                if (event->event_id == MPV_EVENT_QUEUE_OVERFLOW) return -2;
                if (event->event_id == MPV_EVENT_COMMAND_REPLY) {
                    if (event->reply_userdata == 1 && event->error < 0) return -2;
                    // Subtitle requests use IDs above the loadfile request. An
                    // accepted sub-add can still fail while opening the file.
                    if (event->reply_userdata >= 2) {
                        int len = snprintf((char *)out, capacity,
                            "{\"request_id\":%llu,\"error\":\"%s\"}",
                            (unsigned long long)event->reply_userdata, event->error < 0 ? "failed" : "success");
                        if (len <= 0 || (size_t)len >= capacity) return -2;
                        return len;
                    }
                    continue;
                }
                if (event->event_id == MPV_EVENT_PROPERTY_CHANGE) {
                    mpv_event_property *prop = event->data;
                    if (!prop || !prop->name) continue;
                    if (strcmp(prop->name, "video-params") == 0) {
                        if (((LoomMovieSurface *)surface).fitPending && prop->data && prop->format == MPV_FORMAT_NODE) {
                            unsigned budget = 128;
                            fitVideoWindow(nodeValue(prop->data, 0, &budget));
                        }
                        continue;
                    }
                    if (event->reply_userdata < 100 && ![@[@"time-pos", @"duration", @"pause", @"mute",
                            @"track-list", @"speed", @"eof-reached"] containsObject:@(prop->name)]) continue;
                } else if (event->event_id != MPV_EVENT_FILE_LOADED && event->event_id != MPV_EVENT_END_FILE) continue;
                mpv_node node = {0};
                if (core->api.mpv_event_to_node(&node, event) < 0) continue;
                unsigned budget = 8192;
                id obj = nodeValue(&node, 0, &budget);
                core->api.mpv_free_node_contents(&node);
                if (![obj isKindOfClass:NSDictionary.class]) continue;
                NSData *json = [NSJSONSerialization dataWithJSONObject:obj options:0 error:NULL];
                if (!json.length || json.length > capacity) continue;
                memcpy(out, json.bytes, json.length);
                return json.length;
            }
            return 0;
        }
    }
    if (channel < 0) return -2;
    for (;;) {
        char *end = memchr(input, '\n', used);
        if (end) {
            size_t len = end - input;
            if (len > capacity) return -2;
            memcpy(out, input, len);
            used -= len + 1;
            memmove(input, end + 1, used);
            if (len) return (int64_t)len;
            continue;
        }
        if (used == sizeof input) return -2;
        ssize_t n = recv(channel, input + used, sizeof input - used, MSG_DONTWAIT);
        if (!n) return -1;
        if (n < 0) {
            if (errno == EINTR) continue;
            if (errno == EAGAIN || errno == EWOULDBLOCK) return 0;
            return -2;
        }
        used += n;
    }
}
