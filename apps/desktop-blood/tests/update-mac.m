#import "../native/form_input.h"
#import "../native/updates.h"

// No NSApplication, dialogs, network or account access. Resolve the compiled
// Sparkle entry points without starting an updater or checking a live feed.
int main(void) {
    @autoreleasepool {
        NSBundle *app = NSBundle.mainBundle;
        if (!LoomValidUpdateConfiguration(app.infoDictionary)) return 1;
        if (LoomValidUpdateConfiguration(@{@"SUFeedURL": LoomUpdateFeed, @"SUPublicEDKey": @"invalid"})) return 2;
        if (LoomValidUpdateConfiguration(@{@"SUFeedURL": @"http://example.invalid/", @"SUPublicEDKey": app.infoDictionary[@"SUPublicEDKey"]})) return 3;
        if ([app.infoDictionary[@"SUEnableAutomaticChecks"] boolValue]) return 4;
        NSURL *path = [app.privateFrameworksURL URLByAppendingPathComponent:@"Sparkle.framework"];
        NSBundle *sparkle = [NSBundle bundleWithURL:path];
        if (![sparkle.bundleIdentifier isEqual:@"org.sparkle-project.Sparkle"] ||
            ![sparkle loadAndReturnError:NULL]) return 5;
        Class cls = [sparkle classNamed:@"SPUStandardUpdaterController"];
        if (![cls instancesRespondToSelector:@selector(initWithStartingUpdater:updaterDelegate:userDriverDelegate:)] ||
            ![cls instancesRespondToSelector:@selector(checkForUpdates:)]) return 6;
        if (LoomCanPresentForm()) return 7;
        LoomCheckForUpdates();
        return 0;
    }
}
