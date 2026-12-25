// Distribution builds embed the pinned Sparkle framework. Keep development
// and headless builds independent of it and never install an unsigned archive.
#import <AppKit/AppKit.h>

@protocol LoomUpdateController
- (instancetype)initWithStartingUpdater:(BOOL)startUpdater updaterDelegate:(id)delegate userDriverDelegate:(id)driver;
- (void)checkForUpdates:(id)sender;
@end

static NSString *const LoomUpdateFeed = @"https://github.com/mallenkb/LoomTV/releases/download/blood-updates/appcast.xml";

static BOOL LoomValidUpdateConfiguration(NSDictionary *info) {
    NSString *key = info[@"SUPublicEDKey"];
    return [info[@"SUFeedURL"] isEqual:LoomUpdateFeed] &&
        [key isKindOfClass:NSString.class] &&
        [[NSData alloc] initWithBase64EncodedString:key options:0].length == 32;
}

static id<LoomUpdateController> LoomUpdater(void) {
    static id<LoomUpdateController> controller;
    if (controller) return controller;
    NSBundle *app = NSBundle.mainBundle;
    if (!LoomValidUpdateConfiguration(app.infoDictionary)) return nil;
    NSURL *path = [app.privateFrameworksURL URLByAppendingPathComponent:@"Sparkle.framework"];
    NSBundle *framework = [NSBundle bundleWithURL:path];
    if (![framework.bundleIdentifier isEqualToString:@"org.sparkle-project.Sparkle"] ||
        ![framework loadAndReturnError:NULL]) return nil;
    Class cls = [framework classNamed:@"SPUStandardUpdaterController"];
    if (![cls instancesRespondToSelector:@selector(initWithStartingUpdater:updaterDelegate:userDriverDelegate:)] ||
        ![cls instancesRespondToSelector:@selector(checkForUpdates:)]) return nil;
    controller = [(id<LoomUpdateController>)[cls alloc] initWithStartingUpdater:YES updaterDelegate:nil userDriverDelegate:nil];
    return controller;
}

static void LoomCheckForUpdates(void) {
    if (!LoomCanPresentForm()) return;
    id<LoomUpdateController> controller = LoomUpdater();
    if (controller) {
        [controller checkForUpdates:nil];
        return;
    }
    NSAlert *alert = [NSAlert new];
    if (NSBundle.mainBundle.infoDictionary[@"SUPublicEDKey"]) {
        alert.messageText = @"The update service could not start.";
        alert.informativeText = @"Reinstall LoomTV Blood from a signed release to restore in-app updates.";
    } else {
        alert.messageText = @"This is a local build of LoomTV Blood.";
        alert.informativeText = @"Install a signed release to download updates from the app.";
    }
    [alert addButtonWithTitle:@"View releases"];
    [alert addButtonWithTitle:@"Cancel"];
    if ([alert runModal] == NSAlertFirstButtonReturn) {
        [NSWorkspace.sharedWorkspace openURL:[NSURL URLWithString:@"https://github.com/mallenkb/LoomTV/releases"]];
    }
}
