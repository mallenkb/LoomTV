#import <AppKit/AppKit.h>
#import <QuartzCore/QuartzCore.h>
#import <objc/message.h>

// Bun runs in a worker. Cocoa objects belong to the application's main queue.
static void mainQueue(dispatch_block_t work) {
    if ([NSThread isMainThread]) work();
    else dispatch_sync(dispatch_get_main_queue(), work);
}
@interface LoomPlaybackView : NSView
@property(nonatomic,strong) NSMutableArray<NSVisualEffectView *> *controls;
@end
@implementation LoomPlaybackView
- (NSView *)hitTest:(NSPoint)point { return nil; }
@end

void *loomViewCreate(void *handle) {
    __block void *result = NULL;
    mainQueue(^{
        NSView *root = [(__bridge NSWindow *)handle contentView];
        if (!root) return;
        LoomPlaybackView *view = [[LoomPlaybackView alloc] initWithFrame:root.bounds];
        view.controls = [NSMutableArray array];
        view.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
        view.wantsLayer = YES;
        view.layer.backgroundColor = NSColor.blackColor.CGColor;
        [root addSubview:view positioned:NSWindowBelow relativeTo:nil];
        result = (__bridge_retained void *)view;
    });
    return result;
}
void loomViewDestroy(void *ptr) {
    mainQueue(^{ NSView *view = (__bridge_transfer NSView *)ptr; for (NSView *effect in ((LoomPlaybackView *)view).controls) [effect removeFromSuperview]; [view removeFromSuperview]; });
}
void loomViewVisible(void *ptr, bool visible) {
    mainQueue(^{
        LoomPlaybackView *view = (__bridge LoomPlaybackView *)ptr;
        view.hidden = !visible;
        for (NSView *effect in view.controls) effect.hidden = !visible;
    });
}
void loomViewSize(void *ptr, double x, double y, double width, double height, double duration) {
    mainQueue(^{
        NSView *view = (__bridge NSView *)ptr;
        NSRect root = view.superview.bounds;
        NSRect bounds = width < 0 ? root : NSMakeRect(x, NSHeight(root) - y - height, width, height);
        if (duration <= 0) { view.frame = bounds; return; }
        [NSAnimationContext runAnimationGroup:^(NSAnimationContext *context) {
            context.duration = duration;
            view.animator.frame = bounds;
        } completionHandler:nil];
    });
}
void loomViewAutoresize(void *ptr, bool enabled) {
    mainQueue(^{ [(__bridge NSView *)ptr setAutoresizingMask:enabled ? NSViewWidthSizable | NSViewHeightSizable : NSViewNotSizable]; });
}
bool loomViewRebind(void *ptr, void *handle) {
    __block bool changed = false;
    mainQueue(^{
        NSView *root = [(__bridge NSWindow *)handle contentView];
        NSView *view = (__bridge NSView *)ptr;
        if (root && root != view.superview) { [view removeFromSuperview]; [root addSubview:view positioned:NSWindowBelow relativeTo:nil]; changed = true; }
    });
    return changed;
}
void loomWindowMinimum(void *handle, double w, double h) {
    mainQueue(^{ [(__bridge NSWindow *)handle setMinSize:NSMakeSize(w,h)]; });
}
void loomWindowAspect(void *handle, double ratio) {
    mainQueue(^{
        NSWindow *window = (__bridge NSWindow *)handle;
        if (ratio > 0) window.contentAspectRatio = NSMakeSize(ratio,1);
        else window.resizeIncrements = NSMakeSize(1,1);
    });
}
void loomWindowButtons(void *handle, bool visible) {
    mainQueue(^{
        NSWindow *window = (__bridge NSWindow *)handle;
        for (NSNumber *button in @[@(NSWindowCloseButton), @(NSWindowMiniaturizeButton), @(NSWindowZoomButton)])
            [window standardWindowButton:(NSWindowButton)button.integerValue].hidden = !visible;
    });
}

static NSView *loomFindView(NSView *view, Class kind) {
    if ([view isKindOfClass:kind]) return view;
    for (NSView *child in view.subviews) {
        NSView *found = loomFindView(child, kind);
        if (found) return found;
    }
    return nil;
}
// WebKit paces page rendering near 60 fps by default, even on 120 Hz displays.
// Turning off its "PreferPageRenderingUpdatesNear60FPSEnabled" feature lets
// scrolling and animation follow the display, as Chromium does. Low Power Mode
// still caps WebKit at 30 fps; that system policy stays in force.
bool loomWindowFullFrameRate(void *handle) {
    __block bool changed = false;
    mainQueue(^{
        Class webViewClass = NSClassFromString(@"WKWebView");
        Class preferencesClass = NSClassFromString(@"WKPreferences");
        SEL featuresSelector = NSSelectorFromString(@"_features");
        SEL setSelector = NSSelectorFromString(@"_setEnabled:forFeature:");
        if (!webViewClass || ![preferencesClass respondsToSelector:featuresSelector]) return;
        NSView *webView = loomFindView([(__bridge NSWindow *)handle contentView], webViewClass);
        id preferences = [[webView valueForKey:@"configuration"] valueForKey:@"preferences"];
        if (!preferences || ![preferences respondsToSelector:setSelector]) return;
        NSArray *features = ((NSArray *(*)(id, SEL))objc_msgSend)(preferencesClass, featuresSelector);
        for (id feature in features) {
            if (![[feature valueForKey:@"key"] isEqual:@"PreferPageRenderingUpdatesNear60FPSEnabled"]) continue;
            ((void (*)(id, SEL, BOOL, id))objc_msgSend)(preferences, setSelector, NO, feature);
            changed = true;
        }
    });
    return changed;
}

void loomViewControls(void *ptr, const double *regions, int count) {
    mainQueue(^{
        LoomPlaybackView *view = (__bridge LoomPlaybackView *)ptr;
        NSView *root = view.superview;
        if (!root || count < 0 || count > 32) return;
        while (view.controls.count > count) {
            [view.controls.lastObject removeFromSuperview];
            [view.controls removeLastObject];
        }
        for (int i=0; i<count; i++) {
            if (i == view.controls.count) {
                NSVisualEffectView *effect = [[NSVisualEffectView alloc] init];
                effect.wantsLayer = YES; effect.layer.masksToBounds = YES;
                effect.material = NSVisualEffectMaterialHUDWindow;
                effect.blendingMode = NSVisualEffectBlendingModeWithinWindow;
                effect.accessibilityElement = NO;
                [view.controls addObject:effect];
            }
            NSVisualEffectView *effect = view.controls[i];
            if (effect.superview != root) [root addSubview:effect positioned:NSWindowAbove relativeTo:view];
            const double *r = regions+5*i;
            effect.frame = NSIntersectionRect(root.bounds, NSMakeRect(r[0],NSHeight(root.bounds)-r[1]-r[3],r[2],r[3]));
            effect.layer.cornerRadius = MAX(0,r[4]);
            effect.hidden = view.hidden;
        }
    });
}

#import <stdatomic.h>
static _Atomic(uint32_t) powerEvents = 0;
void loomPowerObserve(void) {
    mainQueue(^{
        static dispatch_once_t once;
        dispatch_once(&once, ^{
            NSNotificationCenter *workspace = NSWorkspace.sharedWorkspace.notificationCenter;
            NSArray *signals = @[NSWorkspaceWillSleepNotification, NSWorkspaceDidWakeNotification,
                NSWorkspaceSessionDidResignActiveNotification, NSWorkspaceSessionDidBecomeActiveNotification];
            [signals enumerateObjectsUsingBlock:^(NSString *name, NSUInteger bit, BOOL *stop) {
                [workspace addObserverForName:name object:nil queue:nil usingBlock:^(NSNotification *notification) {
                    atomic_fetch_or(&powerEvents, 1U << bit);
                }];
            }];
            NSArray *locks = @[@"com.apple.screenIsLocked", @"com.apple.screenIsUnlocked"];
            [locks enumerateObjectsUsingBlock:^(NSString *name, NSUInteger bit, BOOL *stop) {
                [NSDistributedNotificationCenter.defaultCenter addObserverForName:name object:nil queue:nil usingBlock:^(NSNotification *notification) {
                    atomic_fetch_or(&powerEvents, 1U << (bit+4));
                }];
            }];
        });
    });
}
uint32_t loomPowerDrain(void) { return atomic_exchange(&powerEvents, 0); }
