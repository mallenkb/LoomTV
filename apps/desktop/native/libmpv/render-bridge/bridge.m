#import <Cocoa/Cocoa.h>
#import <OpenGL/gl3.h>
#include <CoreFoundation/CoreFoundation.h>
#include <dlfcn.h>
#include <math.h>
#include <stdatomic.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <mpv/client.h>
#include <mpv/render_gl.h>
#include <stdbool.h>
#include "bridge.h"
#include "subtitle-blur.h"

#define LM_API_TYPE MPV_RENDER_PARAM_API_TYPE
#define LM_GL_INIT MPV_RENDER_PARAM_OPENGL_INIT_PARAMS
#define LM_GL_FBO MPV_RENDER_PARAM_OPENGL_FBO
#define LM_FLIP_Y MPV_RENDER_PARAM_FLIP_Y
#define LM_BLOCK_FOR_TARGET_TIME MPV_RENDER_PARAM_BLOCK_FOR_TARGET_TIME
#define LM_SKIP_RENDERING MPV_RENDER_PARAM_SKIP_RENDERING

// This bridge never starts a process. Each opaque engine owns one libmpv core,
// one event queue and at most one render context. Hosts own the surrounding
// LibVLC-compatible child view and must serialize control calls per engine.
#define LM_EXPORT __attribute__((visibility("default")))
#define LM_SYMBOLS(X) \
 X(unsigned long, mpv_client_api_version, (void)) \
 X(mpv_handle *, mpv_create, (void)) \
 X(int, mpv_initialize, (mpv_handle *)) \
 X(int, mpv_set_option_string, (mpv_handle *, const char *, const char *)) \
 X(int, mpv_set_property_string, (mpv_handle *, const char *, const char *)) \
 X(int, mpv_set_property_async, (mpv_handle *, uint64_t, const char *, mpv_format, void *)) \
 X(int, mpv_get_property_async, (mpv_handle *, uint64_t, const char *, mpv_format)) \
 X(int, mpv_command_async, (mpv_handle *, uint64_t, const char **)) \
 X(int, mpv_observe_property, (mpv_handle *, uint64_t, const char *, mpv_format)) \
 X(mpv_event *, mpv_wait_event, (mpv_handle *, double)) \
 X(int, mpv_event_to_node, (mpv_node *, mpv_event *)) \
 X(void, mpv_free_node_contents, (mpv_node *)) \
 X(const char *, mpv_error_string, (int)) \
 X(void, mpv_terminate_destroy, (mpv_handle *)) \
 X(int, mpv_render_context_create, (mpv_render_context **, mpv_handle *, mpv_render_param *)) \
 X(void, mpv_render_context_set_update_callback, (mpv_render_context *, void (*)(void *), void *)) \
 X(uint64_t, mpv_render_context_update, (mpv_render_context *)) \
 X(int, mpv_render_context_render, (mpv_render_context *, mpv_render_param *)) \
 X(void, mpv_render_context_report_swap, (mpv_render_context *)) \
 X(void, mpv_render_context_free, (mpv_render_context *))
typedef struct {
#define FIELD(result, name, args) result (*name) args;
 LM_SYMBOLS(FIELD)
#undef FIELD
} LMApi;

@class LMView;
@interface LMSignal : NSObject {
@public _Atomic(bool) pending;
}
@property(nonatomic, weak) LMView *view;
@end
@implementation LMSignal
@end

@interface LMView : NSOpenGLView {
@public LMApi api;
@public mpv_render_context *renderer;
@public _Atomic(int) renderError;
// Frames render and present on renderQueue, never on AppKit's thread:
// flushBuffer waits on a window-server round trip that held Electron's main
// thread for most of every frame while a video opened. AppKit's thread only
// records the target size and visibility below and updates the context
// under CGLLockContext.
@public dispatch_queue_t renderQueue;
@public _Atomic(bool) renderQueued;
@public _Atomic(bool) forceQueued;
@public _Atomic(bool) skipRendering;
@public _Atomic(int) targetWidth;
@public _Atomic(int) targetHeight;
@public _Atomic(bool) disposed;
}
@property(nonatomic, strong) LMSignal *signal;
@property(nonatomic, strong) LMSubtitleBlur *subtitleBlur;
@property(nonatomic, strong) NSOpenGLContext *renderContext;
- (void)renderFrame:(BOOL)force;
- (void)scheduleRender:(BOOL)force;
- (void)updateTargetMetrics;
- (void)disposeRenderer;
@end

@interface LMEngine : NSObject {
@public LMApi api;
@public void *library;
@public mpv_handle *player;
@public LMView *view;
}
@end
@implementation LMEngine
- (void)dealloc {
    // destroy() must detach the renderer on AppKit's thread first.
    NSCAssert(view == nil, @"A libmpv renderer outlived its engine owner.");
    if (player) api.mpv_terminate_destroy(player);
    if (library) dlclose(library);
}
@end

static void copyError(char *output, size_t size, NSString *message) {
    if (output && size) snprintf(output, size, "%s", message.UTF8String ?: "libmpv failed.");
}
static void mainSync(dispatch_block_t block) {
    if (NSThread.isMainThread) block();
    else dispatch_sync(dispatch_get_main_queue(), block);
}
static void *getProc(void *context, const char *name) {
    (void)context;
    return dlsym(RTLD_DEFAULT, name);
}
static void renderUpdate(void *context) {
    @autoreleasepool {
        LMSignal *signal = (__bridge LMSignal *)context;
        [signal.view scheduleRender:NO];
    }
}
@implementation LMView
- (BOOL)isOpaque { return YES; }
- (BOOL)acceptsFirstResponder { return NO; }
- (NSView *)hitTest:(NSPoint)point { (void)point; return nil; }
- (void)update {
    // AppKit calls this on its thread when the drawable changes. The render
    // queue may be presenting with the same context.
    NSOpenGLContext *context = self.renderContext ?: self.openGLContext;
    CGLContextObj cgl = context.CGLContextObj;
    if (cgl) CGLLockContext(cgl);
    [super update];
    if (cgl) CGLUnlockContext(cgl);
}
- (void)reshape {
    [super reshape];
    [self update];
    [self updateTargetMetrics];
    [self scheduleRender:YES];
}
- (void)viewDidMoveToWindow {
    [super viewDidMoveToWindow];
    [NSNotificationCenter.defaultCenter removeObserver:self];
    NSWindow *window = self.window;
    if (window) {
        for (NSNotificationName name in @[NSWindowDidMiniaturizeNotification, NSWindowDidDeminiaturizeNotification,
                                          NSWindowDidChangeOcclusionStateNotification, NSWindowDidChangeBackingPropertiesNotification]) {
            [NSNotificationCenter.defaultCenter addObserver:self selector:@selector(windowStateChanged:) name:name object:window];
        }
    }
    [self updateTargetMetrics];
}
- (void)windowStateChanged:(NSNotification *)notification {
    (void)notification;
    [self updateTargetMetrics];
    [self scheduleRender:YES];
}
// AppKit's thread only. The render queue reads these values atomically.
- (void)updateTargetMetrics {
    NSRect pixels = [self convertRectToBacking:self.bounds];
    atomic_store(&targetWidth, MAX(1, MIN(32768, (int)pixels.size.width)));
    atomic_store(&targetHeight, MAX(1, MIN(32768, (int)pixels.size.height)));
    NSWindow *window = self.window;
    atomic_store(&skipRendering, !window || !window.isVisible || window.isMiniaturized);
}
- (void)drawRect:(NSRect)rect { (void)rect; [self scheduleRender:YES]; }
// Any thread. Coalesces mpv update callbacks and AppKit expose requests.
- (void)scheduleRender:(BOOL)force {
    if (!renderQueue || atomic_load(&disposed)) return;
    if (force) atomic_store(&forceQueued, true);
    if (atomic_exchange(&renderQueued, true)) return;
    __weak LMView *weakView = self;
    dispatch_async(renderQueue, ^{
        LMView *view = weakView;
        if (!view) return;
        atomic_store(&view->renderQueued, false);
        BOOL forced = atomic_exchange(&view->forceQueued, false);
        [view renderFrame:forced];
        // A pooled GCD thread must not keep the context alive after close.
        [NSOpenGLContext clearCurrentContext];
    });
}
- (void)dealloc {
    [NSNotificationCenter.defaultCenter removeObserver:self];
}
- (void)disposeRenderer {
    NSCAssert(NSThread.isMainThread, @"A libmpv render view must be disposed on AppKit's thread.");
    self.signal.view = nil;
    atomic_store(&disposed, true);
    [NSNotificationCenter.defaultCenter removeObserver:self];
    NSOpenGLContext *context = self.renderContext ?: self.openGLContext;
    // Free the renderer on the queue that draws with it, after any frame in
    // flight. The render queue never waits on AppKit's thread.
    dispatch_block_t release = ^{
        CGLContextObj cgl = context.CGLContextObj;
        if (cgl) CGLLockContext(cgl);
        [context makeCurrentContext];
        if (self->renderer) {
            self->api.mpv_render_context_set_update_callback(self->renderer, NULL, NULL);
            self->api.mpv_render_context_free(self->renderer);
            self->renderer = NULL;
        }
        [self.subtitleBlur dispose];
        if (cgl) CGLUnlockContext(cgl);
    };
    if (renderQueue) {
        dispatch_sync(renderQueue, ^{
            release();
            [NSOpenGLContext clearCurrentContext];
        });
    } else release();
    self.subtitleBlur = nil;
    self.signal = nil;
    [context makeCurrentContext];
    if (context && self.window) {
        // AppKit can cache the last presented backing pair after GL detaches.
        // Retire the full-size image while this hidden view still has a window.
        [self setFrameSize:NSMakeSize(1, 1)];
        [context update];
        [context makeCurrentContext];
        glViewport(0, 0, 1, 1);
        glDisable(GL_SCISSOR_TEST);
        glClearColor(0, 0, 0, 0);
        glClear(GL_COLOR_BUFFER_BIT);
        [context flushBuffer];
        glFinish();
    } else if (context) glFlush();
    [self removeFromSuperview];
    [context clearDrawable];
    // AppKit's thread retains its current context independently of the view.
    // Detach both owners so closing releases the Retina drawable and buffers.
    if (NSOpenGLContext.currentContext == context) [NSOpenGLContext clearCurrentContext];
    [self clearGLContext];
    self.renderContext = nil;
}
// Runs on the render queue, or directly in the bridge's own tests. Every
// use of the GL context holds its CGL lock.
- (void)renderFrame:(BOOL)force {
    NSOpenGLContext *context = self.renderContext ?: self.openGLContext;
    CGLContextObj cgl = context.CGLContextObj;
    if (!renderer || !cgl) return;
    CGLLockContext(cgl);
    @try {
        if (!renderer) return;
        [context makeCurrentContext];
        uint64_t update = api.mpv_render_context_update(renderer);
        // AppKit may ask for a frame before the queued mpv update runs. Keep
        // its expose redraws and skip the redundant callback presentation.
        if (!force && !(update & MPV_RENDER_UPDATE_FRAME)) return;
        mpv_opengl_fbo fbo = {0, atomic_load(&targetWidth), atomic_load(&targetHeight), 0};
        int flip = 1, block = 0;
        int skip = atomic_load(&skipRendering) ? 1 : 0;
        mpv_render_param params[] = {
            {LM_GL_FBO, &fbo}, {LM_FLIP_Y, &flip},
            {LM_BLOCK_FOR_TARGET_TIME, &block}, {LM_SKIP_RENDERING, &skip}, {0, NULL}
        };
        int result = api.mpv_render_context_render(renderer, params);
        if (result < 0) { atomic_store(&renderError, result); return; }
        if (!skip) {
            [self.subtitleBlur renderWidth:fbo.w height:fbo.h];
            [context flushBuffer];
            api.mpv_render_context_report_swap(renderer);
        }
    } @finally {
        CGLUnlockContext(cgl);
    }
}
@end

LM_EXPORT uint32_t loom_mpv_bridge_version(void) { return LOOM_MPV_BRIDGE_VERSION; }

// Call on a worker thread. No AppKit objects or playback surfaces are created
// here. The caller can keep one prepared, idle core ready for the next session.
LM_EXPORT void *loom_mpv_create(const char *path, char *error, size_t capacity) {
    @autoreleasepool {
        if (error && capacity) error[0] = '\0';
        if (!path || path[0] != '/') {
            copyError(error, capacity, @"libmpv requires an absolute library path.");
            return NULL;
        }
        LMEngine *engine = [LMEngine new];
        engine->library = dlopen(path, RTLD_NOW | RTLD_LOCAL);
        if (!engine->library) {
            const char *reason = dlerror();
            copyError(error, capacity, reason ? @(reason) : @"Could not load libmpv.");
            return NULL;
        }
#define LOAD(result, name, args) \
        engine->api.name = (result (*) args)dlsym(engine->library, #name); \
        if (!engine->api.name) { copyError(error, capacity, @"Missing libmpv symbol: " @#name); return NULL; }
        LM_SYMBOLS(LOAD)
#undef LOAD
        if ((engine->api.mpv_client_api_version() >> 16) != 2) {
            copyError(error, capacity, @"This bridge requires libmpv client API major version 2.");
            return NULL;
        }
        engine->player = engine->api.mpv_create();
        if (!engine->player) {
            copyError(error, capacity, @"libmpv could not allocate a playback core.");
            return NULL;
        }
        const char *options[][2] = {
            {"vo", "libmpv"}, {"config", "no"}, {"load-scripts", "no"},
            {"osc", "no"}, {"ytdl", "no"}, {"terminal", "no"},
            {"input-terminal", "no"}, {"input-default-bindings", "no"},
            {"input-vo-keyboard", "no"}, {"input-media-keys", "no"},
            {"idle", "yes"}, {"keep-open", "yes"}, {"force-window", "no"},
            {"osd-level", "0"}, {"audio-display", "no"}, {"hwdec", "auto-safe"},
            // Extra libavcodec hardware threads retain full-size decoder state.
            // One worker reduces 4K VideoToolbox memory; software fallback keeps
            // its separate automatic thread count and rendering stays unchanged.
            {"hwdec-threads", "1"},
            {"sub-auto", "no"}, {"audio-file-auto", "no"}, {"cover-art-auto", "no"},
            {"stop-screensaver", "no"}, {"video-timing-offset", "0"}
        };
        for (size_t i = 0; i < sizeof(options) / sizeof(options[0]); ++i) {
            int code = engine->api.mpv_set_option_string(engine->player, options[i][0], options[i][1]);
            // Before mpv 0.41, hardware decoding already used one thread and
            // this option did not exist. Keep those API-2 runtimes usable.
            if (code == MPV_ERROR_OPTION_NOT_FOUND && strcmp(options[i][0], "hwdec-threads") == 0) continue;
            if (code < 0) {
                copyError(error, capacity, [NSString stringWithFormat:@"libmpv option %s: %s", options[i][0], engine->api.mpv_error_string(code)]);
                return NULL;
            }
        }
        int code = engine->api.mpv_initialize(engine->player);
        if (code < 0) {
            copyError(error, capacity, @(engine->api.mpv_error_string(code)));
            return NULL;
        }
        const char *properties[] = {
            "time-pos", "duration", "pause", "volume", "mute", "speed", "track-list",
            "video-params", "hwdec-current", "frame-drop-count", "decoder-frame-drop-count",
            "demuxer-cache-duration", "demuxer-cache-state", "cache-buffering-state", "paused-for-cache", "video-codec", "estimated-vf-fps",
            "eof-reached", "current-ao"
        };
        for (size_t i = 0; i < sizeof(properties) / sizeof(properties[0]); ++i) {
            code = engine->api.mpv_observe_property(engine->player, i + 1, properties[i], MPV_FORMAT_NODE);
            if (code < 0) {
                copyError(error, capacity, @(engine->api.mpv_error_string(code)));
                return NULL;
            }
        }
        return (__bridge_retained void *)engine;
    }
}

// parent is the existing native child host beneath the React controls, never
// an NSWindow or a pointer supplied by renderer JavaScript.
LM_EXPORT int loom_mpv_attach(void *opaque, void *parent, char *error, size_t capacity) {
    @autoreleasepool {
        if (!opaque || !parent) { copyError(error, capacity, @"The native video parent is missing."); return -1; }
        LMEngine *engine = (__bridge LMEngine *)opaque;
        __block int result = 0;
        mainSync(^{
            if (engine->view) { result = -1; copyError(error, capacity, @"This engine already owns a renderer."); return; }
            @try {
                NSView *host = (__bridge NSView *)parent;
                NSOpenGLPixelFormatAttribute attributes[] = {
                    NSOpenGLPFAOpenGLProfile, NSOpenGLProfileVersion3_2Core,
                    NSOpenGLPFADoubleBuffer, NSOpenGLPFAAccelerated,
                    NSOpenGLPFAColorSize, 24, NSOpenGLPFAAlphaSize, 8, 0
                };
                NSOpenGLPixelFormat *format = [[NSOpenGLPixelFormat alloc] initWithAttributes:attributes];
                if (!format) { result = -1; copyError(error, capacity, @"No supported OpenGL pixel format."); return; }
                LMView *view = [[LMView alloc] initWithFrame:host.bounds pixelFormat:format];
                engine->view = view;
                if (!view || !view.openGLContext) { result = -1; copyError(error, capacity, @"Could not create the libmpv render view."); return; }
                view->api = engine->api;
                view.subtitleBlur = [LMSubtitleBlur new];
                view.renderContext = view.openGLContext;
                atomic_init(&view->renderError, 0);
                atomic_init(&view->renderQueued, false);
                atomic_init(&view->forceQueued, false);
                atomic_init(&view->skipRendering, true);
                atomic_init(&view->targetWidth, 1);
                atomic_init(&view->targetHeight, 1);
                atomic_init(&view->disposed, false);
                view.wantsBestResolutionOpenGLSurface = YES;
                view.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
                [view.openGLContext makeCurrentContext];
                mpv_opengl_init_params gl = {getProc, NULL};
                mpv_render_param parameters[] = {{LM_API_TYPE, "opengl"}, {LM_GL_INIT, &gl}, {0, NULL}};
                result = engine->api.mpv_render_context_create(&view->renderer, engine->player, parameters);
                if (result < 0) { copyError(error, capacity, @(engine->api.mpv_error_string(result))); return; }
                view.signal = [LMSignal new];
                LMSignal *signal = view.signal;
                atomic_init(&signal->pending, false);
                view.signal.view = view;
                [host addSubview:view positioned:NSWindowBelow relativeTo:nil];
                [view update];
                [view updateTargetMetrics];
                // Created last: a failed attach above never queues a frame.
                view->renderQueue = dispatch_queue_create("app.loomtv.mpv-render",
                    dispatch_queue_attr_make_with_qos_class(DISPATCH_QUEUE_SERIAL, QOS_CLASS_USER_INTERACTIVE, 0));
                engine->api.mpv_render_context_set_update_callback(view->renderer, renderUpdate, (__bridge void *)view.signal);
            } @catch (NSException *exception) {
                result = -1;
                copyError(error, capacity, exception.reason ?: @"The native render view could not attach.");
            } @finally {
                if (result < 0) {
                    [engine->view disposeRenderer];
                    engine->view = nil;
                }
            }
        });
        return result;
    }
}

static BOOL allowedCommand(NSArray *args) {
    if (args.count == 0 || args.count > 32 || ![args[0] isKindOfClass:NSString.class]) return NO;
    NSString *verb = args[0];
    // Authorization and typed property validation belong to the desktop host.
    // No script loading, shell commands, runtime reconfiguration or new windows.
    return [@[@"set_property", @"set_property_async", @"seek", @"loadfile", @"sub-add", @"stop", @"get_seek_position"] containsObject:verb];
}
LM_EXPORT int loom_mpv_command(void *opaque, uint64_t request, const char *json, char *error, size_t capacity) {
    @autoreleasepool {
        if (!opaque || !json || strnlen(json, 2097153) > 2097152) { copyError(error, capacity, @"Invalid playback command."); return -1; }
        LMEngine *engine = (__bridge LMEngine *)opaque;
        NSData *data = [[NSString stringWithUTF8String:json] dataUsingEncoding:NSUTF8StringEncoding];
        id value = data ? [NSJSONSerialization JSONObjectWithData:data options:0 error:NULL] : nil;
        if (![value isKindOfClass:NSArray.class] || !allowedCommand(value)) { copyError(error, capacity, @"Unsupported playback command."); return -1; }
        NSArray *args = value;
        if ([args[0] isEqual:@"loadfile"] && !engine->view) { copyError(error, capacity, @"The native renderer must attach before loading media."); return -1; }
        if ([args[0] isEqual:@"get_seek_position"]) {
            int code = args.count == 1
                ? engine->api.mpv_get_property_async(engine->player, request, "time-pos", MPV_FORMAT_DOUBLE)
                : MPV_ERROR_INVALID_PARAMETER;
            if (code < 0) copyError(error, capacity, @(engine->api.mpv_error_string(code)));
            return code;
        }
        NSMutableArray<NSString *> *strings = [NSMutableArray arrayWithCapacity:args.count];
        for (id argument in args) {
            NSString *text;
            if ([argument isKindOfClass:NSString.class]) text = argument;
            else if ([argument isKindOfClass:NSNumber.class] && isfinite([argument doubleValue])) {
                text = CFGetTypeID((__bridge CFTypeRef)argument) == CFBooleanGetTypeID() ? ([argument boolValue] ? @"yes" : @"no") : [argument stringValue];
            } else { copyError(error, capacity, @"Playback commands accept only strings and finite numbers."); return -1; }
            NSData *bytes = [text dataUsingEncoding:NSUTF8StringEncoding];
            if (bytes.length > 65536 || memchr(bytes.bytes, 0, bytes.length)) { copyError(error, capacity, @"Invalid command argument."); return -1; }
            [strings addObject:text];
        }
        const char **argv = calloc(strings.count + 1, sizeof(char *));
        if (!argv) { copyError(error, capacity, @"Could not allocate the playback command."); return -1; }
        for (NSUInteger i = 0; i < strings.count; ++i) argv[i] = strings[i].UTF8String;
        int code;
        if ([args[0] isEqual:@"set_property"]) {
            code = strings.count == 3
                ? engine->api.mpv_set_property_string(engine->player, argv[1], argv[2])
                : MPV_ERROR_INVALID_PARAMETER;
        } else if ([args[0] isEqual:@"set_property_async"]) {
            // mpv_set_property_string waits for the core thread, which held
            // Electron's main thread 30-50 ms on every pause. The async form
            // copies the value and reports failure as set-property-reply.
            char *value = (char *)argv[2];
            code = strings.count == 3
                ? engine->api.mpv_set_property_async(engine->player, request, argv[1], MPV_FORMAT_STRING, &value)
                : MPV_ERROR_INVALID_PARAMETER;
        } else {
            code = engine->api.mpv_command_async(engine->player, request, argv);
        }
        free(argv);
        if (code < 0) copyError(error, capacity, @(engine->api.mpv_error_string(code)));
        return code;
    }
}

static id nodeValue(const mpv_node *node, unsigned depth, unsigned *budget) {
    if (!node || depth > 24 || *budget == 0) return NSNull.null;
    --*budget;
    switch (node->format) {
        case MPV_FORMAT_STRING:
        case MPV_FORMAT_OSD_STRING: {
            if (!node->u.string) return @"";
            size_t size = strnlen(node->u.string, 65537);
            if (size > 65536) return NSNull.null;
            return [[NSString alloc] initWithBytes:node->u.string length:size encoding:NSUTF8StringEncoding] ?: NSNull.null;
        }
        // @YES/@NO serialize as JSON true/false; @(flag != 0) is an int and became 1/0.
        case MPV_FORMAT_FLAG: return node->u.flag ? @YES : @NO;
        case MPV_FORMAT_INT64: return @(node->u.int64);
        case MPV_FORMAT_DOUBLE: return isfinite(node->u.double_) ? @(node->u.double_) : NSNull.null;
        case MPV_FORMAT_NODE_ARRAY:
        case MPV_FORMAT_NODE_MAP: {
            mpv_node_list *list = node->u.list;
            if (!list || list->num < 0 || list->num > 4096 || (list->num && !list->values)) return NSNull.null;
            if (node->format == MPV_FORMAT_NODE_ARRAY) {
                NSMutableArray *array = [NSMutableArray array];
                for (int i = 0; i < list->num && *budget; ++i) [array addObject:nodeValue(&list->values[i], depth + 1, budget)];
                return array;
            }
            if (list->num && !list->keys) return NSNull.null;
            NSMutableDictionary *map = [NSMutableDictionary dictionary];
            for (int i = 0; i < list->num && *budget; ++i) {
                if (!list->keys[i] || strnlen(list->keys[i], 513) > 512) continue;
                NSString *key = @(list->keys[i]);
                if (key) map[key] = nodeValue(&list->values[i], depth + 1, budget);
            }
            return map;
        }
        default: return NSNull.null;
    }
}
static id seekableRanges(const mpv_event_property *property) {
    const mpv_node *cache = property->format == MPV_FORMAT_NODE ? property->data : NULL;
    if (!cache || cache->format != MPV_FORMAT_NODE_MAP || !cache->u.list) return NSNull.null;
    const mpv_node_list *fields = cache->u.list;
    if (!fields->keys || !fields->values || fields->num > 4096) return NSNull.null;
    for (int i = 0; i < fields->num; ++i) {
        if (fields->keys[i] && strcmp(fields->keys[i], "seekable-ranges") == 0) {
            unsigned budget = 8192;
            return nodeValue(&fields->values[i], 0, &budget);
        }
    }
    return NSNull.null;
}
static NSData *pollEvents(void *opaque) {
    if (!opaque) return nil;
    LMEngine *engine = (__bridge LMEngine *)opaque;
    NSMutableArray *events = [NSMutableArray array];
    for (unsigned i = 0; i < 128; ++i) {
        mpv_event *event = engine->api.mpv_wait_event(engine->player, 0);
        if (!event || event->event_id == MPV_EVENT_NONE) break;
        if (event->event_id == MPV_EVENT_QUEUE_OVERFLOW) { [events addObject:@{@"event": @"bridge-error", @"error": @"libmpv's event queue overflowed."}]; continue; }
        if (event->event_id == MPV_EVENT_PROPERTY_CHANGE) {
            const mpv_event_property *property = event->data;
            if (property && property->name && strcmp(property->name, "demuxer-cache-state") == 0) {
                // Consumers need the seekable ranges from this frequently updated map.
                [events addObject:@{@"event": @"property-change", @"name": @"demuxer-cache-state",
                    @"data": @{@"seekable-ranges": seekableRanges(property)}}];
                continue;
            }
        }
        if (event->event_id == MPV_EVENT_GET_PROPERTY_REPLY) {
            const mpv_event_property *property = event->data;
            double position = property && property->format == MPV_FORMAT_DOUBLE && property->data
                ? *(const double *)property->data : NAN;
            [events addObject:@{@"event": @"get-property-reply", @"request_id": @(event->reply_userdata),
                @"data": isfinite(position) ? @(position) : NSNull.null}];
            continue;
        }
        mpv_node node = {0};
        if (engine->api.mpv_event_to_node(&node, event) < 0) continue;
        unsigned budget = 8192;
        id converted = nodeValue(&node, 0, &budget);
        engine->api.mpv_free_node_contents(&node);
        if ([converted isKindOfClass:NSDictionary.class]) {
            NSMutableDictionary *row = [converted mutableCopy];
            if (event->reply_userdata) row[@"request_id"] = @(event->reply_userdata);
            if (event->error < 0) row[@"error"] = @(engine->api.mpv_error_string(event->error));
            [events addObject:row];
        }
    }
    // Hosts poll only while attached; attach/destroy are serialized with poll.
    LMView *view = engine->view;
    if (view) {
        int code = atomic_exchange(&view->renderError, 0);
        if (code < 0) [events addObject:@{@"event": @"bridge-error", @"error": @(engine->api.mpv_error_string(code))}];
    }
    if (!events.count) return nil;
    NSData *data = [NSJSONSerialization dataWithJSONObject:events options:0 error:NULL];
    return data && data.length <= 2097152 ? data
        : [@"[{\"event\":\"bridge-error\",\"error\":\"Native playback events exceeded the size limit.\"}]" dataUsingEncoding:NSUTF8StringEncoding];
}
LM_EXPORT char *loom_mpv_poll(void *opaque) {
    @autoreleasepool {
        NSData *events = pollEvents(opaque);
        return events ? strndup(events.bytes, events.length) : NULL;
    }
}
LM_EXPORT void loom_mpv_free(void *pointer) { free(pointer); }
LM_EXPORT int loom_mpv_set_subtitle_blur(void *opaque, const char *json) {
    if (!opaque || !json) return -1;
    @autoreleasepool {
        size_t size = strnlen(json, 16385);
        if (size > 16384) return -1;
        NSData *data = [NSData dataWithBytes:json length:size];
        id value = [NSJSONSerialization JSONObjectWithData:data options:NSJSONReadingFragmentsAllowed error:NULL];
        if (value != [NSNull null] && ![value isKindOfClass:[NSDictionary class]]) return -1;
        NSDictionary *layout = value == [NSNull null] ? nil : value;
        if (layout) {
            id lines = layout[@"lines"];
            if (![lines isKindOfClass:[NSArray class]] || [lines count] > 32 || [lines count] < 1) return -1;
            NSArray *keys = @[@"width", @"height", @"radius", @"cornerRadius"];
            for (NSString *key in keys) {
                id number = layout[key];
                if (![number isKindOfClass:[NSNumber class]] || !isfinite([number doubleValue]) || [number doubleValue] < 0) return -1;
            }
            if ([layout[@"width"] doubleValue] <= 0 || [layout[@"height"] doubleValue] <= 0
                || [layout[@"radius"] doubleValue] > 24 || [layout[@"cornerRadius"] doubleValue] > 12) return -1;
            for (id line in lines) {
                if (![line isKindOfClass:[NSDictionary class]]) return -1;
                for (NSString *key in @[@"x", @"y", @"width", @"height"]) {
                    id number = line[key];
                    if (![number isKindOfClass:[NSNumber class]] || !isfinite([number doubleValue])
                        || fabs([number doubleValue]) > 100000) return -1;
                }
                if ([line[@"width"] doubleValue] <= 0 || [line[@"height"] doubleValue] <= 0) return -1;
            }
        }
        LMEngine *engine = (__bridge LMEngine *)opaque;
        __block int result = -1;
        mainSync(^{
            LMView *view = engine->view;
            if (!view || !view->renderer) return;
            LMSubtitleBlur *blur = view.subtitleBlur;
            // The render queue reads the layout while drawing.
            if (view->renderQueue) dispatch_async(view->renderQueue, ^{ [blur setLayout:layout]; });
            else [blur setLayout:layout];
            [view scheduleRender:YES];
            result = 0;
        });
        return result;
    }
}
LM_EXPORT int loom_mpv_poll_into(void *opaque, char *output, size_t capacity) {
    if (!output || capacity < 2) return -1;
    output[0] = '\0';
    @autoreleasepool {
        NSData *events = pollEvents(opaque);
        if (!events) return 0;
        size_t length = events.length;
        if (length >= capacity) return -1;
        memcpy(output, events.bytes, length);
        output[length] = '\0';
        return (int)length;
    }
}

// Call on a worker. AppKit detaches and frees the render context before the
// blocking core shutdown. A queued render callback owns only a weak view.
// Returns int, not void: koffi's .async on a void-returning function crashes
// Electron 43's main process, and this function is always called through it.
LM_EXPORT int loom_mpv_destroy(void *opaque) {
    if (!opaque) return 0;
    @autoreleasepool {
        LMEngine *engine = (__bridge_transfer LMEngine *)opaque;
        mainSync(^{
            [engine->view disposeRenderer];
            engine->view = nil;
        });
        // LMEngine dealloc now owns the only core and dlopen references.
    }
    return 0;
}
