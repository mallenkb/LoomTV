#import <AppKit/AppKit.h>
#import <Security/Security.h>
#import <WebKit/WebKit.h>
#include <fcntl.h>
#include <sys/stat.h>
#include <unistd.h>

static NSString *const savedOrigin = @"LoomBloodViewerOrigin";

static NSURL *serverOrigin(NSString *text) {
    if (!text.length || text.length > 2048 || [text containsString:@"\\"] ||
        [text rangeOfCharacterFromSet:NSCharacterSet.controlCharacterSet].location != NSNotFound) return nil;
    NSURLComponents *parts = [NSURLComponents componentsWithString:text];
    if (![parts.scheme.lowercaseString isEqualToString:@"https"] || !parts.host.length ||
        parts.user || parts.password || parts.query || parts.fragment ||
        (parts.port && (parts.port.integerValue < 1 || parts.port.integerValue > 65535)) ||
        (parts.path.length && ![parts.path isEqualToString:@"/"])) return nil;
    parts.path = @"";
    return parts.URL;
}

// Use only the public endpoint data. The viewer handles sign-in itself.
static NSDictionary *desktopEndpoint(void) {
    NSString *directory = NSProcessInfo.processInfo.environment[@"LOOMTV_DATA_DIR"];
    if (!directory.length) {
        NSURL *support = [NSFileManager.defaultManager URLsForDirectory:NSApplicationSupportDirectory
                                                             inDomains:NSUserDomainMask].firstObject;
        directory = [support.path stringByAppendingPathComponent:@"LoomTV"];
    }
    if (!directory.length) return nil;
    NSString *path = [directory stringByAppendingPathComponent:@"live-desktop-server.json"];
    int fd = open(path.fileSystemRepresentation, O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC);
    if (fd < 0) return nil;
    struct stat file;
    if (fstat(fd, &file) || !S_ISREG(file.st_mode) || file.st_uid != geteuid() ||
        (file.st_mode & 0077) || file.st_size <= 0 || file.st_size > 262144) {
        close(fd);
        return nil;
    }
    NSFileHandle *handle = [[NSFileHandle alloc] initWithFileDescriptor:fd closeOnDealloc:YES];
    NSData *data = [handle readDataUpToLength:file.st_size error:nil];
    [handle closeAndReturnError:nil];
    if (data.length != file.st_size) return nil;
    id endpoint = [NSJSONSerialization JSONObjectWithData:data options:0 error:nil];
    if (![endpoint isKindOfClass:NSDictionary.class] || ![endpoint[@"version"] isEqual:@1] ||
        ![endpoint[@"origin"] isKindOfClass:NSString.class] ||
        ![endpoint[@"certificatePem"] isKindOfClass:NSString.class]) return nil;
    return endpoint;
}

static NSInteger port(NSURL *url) { return url.port ? url.port.integerValue : 443; }

@interface LoomServerViewer : NSObject <WKNavigationDelegate, NSWindowDelegate>
@property(nonatomic, strong) NSWindow *window;
@property(nonatomic, strong) NSURL *origin;
@property(nonatomic, strong) NSData *pin;
@end

static LoomServerViewer *viewer;

@implementation LoomServerViewer
- (void)windowWillClose:(NSNotification *)notification {
    WKWebView *web = (WKWebView *)self.window.contentView;
    web.navigationDelegate = nil;
    [web stopLoading];
    self.window.contentView = nil;
    if (viewer == self) viewer = nil;
}

- (BOOL)matches:(NSURL *)url {
    return !url.user && !url.password && [url.scheme.lowercaseString isEqualToString:@"https"] &&
           [url.host.lowercaseString isEqualToString:self.origin.host.lowercaseString] &&
           port(url) == port(self.origin);
}

- (void)webView:(WKWebView *)web decidePolicyForNavigationAction:(WKNavigationAction *)action
 decisionHandler:(void (^)(WKNavigationActionPolicy))decide {
    decide([self matches:action.request.URL] ? WKNavigationActionPolicyAllow : WKNavigationActionPolicyCancel);
}

- (void)webView:(WKWebView *)web didReceiveAuthenticationChallenge:(NSURLAuthenticationChallenge *)challenge
 completionHandler:(void (^)(NSURLSessionAuthChallengeDisposition, NSURLCredential *))finish {
    NSURLProtectionSpace *space = challenge.protectionSpace;
    if (!self.pin || ![space.authenticationMethod isEqual:NSURLAuthenticationMethodServerTrust] ||
        ![space.host isEqual:self.origin.host] || space.port != port(self.origin) ||
        ![space.protocol isEqual:@"https"]) {
        finish(NSURLSessionAuthChallengePerformDefaultHandling, nil);
        return;
    }
    // Electron issues a certificate for localhost and publishes a numeric loopback URL.
    // Require its exact leaf, current validity, and macOS SSL policy for localhost.
    SecTrustRef trust = space.serverTrust;
    NSArray *chain = trust ? CFBridgingRelease(SecTrustCopyCertificateChain(trust)) : nil;
    SecCertificateRef leaf = (__bridge SecCertificateRef)chain.firstObject;
    NSData *der = leaf ? CFBridgingRelease(SecCertificateCopyData(leaf)) : nil;
    if ([self.pin isEqualToData:der]) {
        NSDate *start = CFBridgingRelease(SecCertificateCopyNotValidBeforeDate(leaf));
        NSDate *end = CFBridgingRelease(SecCertificateCopyNotValidAfterDate(leaf));
        SecPolicyRef policy = SecPolicyCreateSSL(true, CFSTR("localhost"));
        BOOL valid = start && end && start.timeIntervalSinceNow <= 0 && end.timeIntervalSinceNow >= 0 &&
                     SecTrustSetPolicies(trust, policy) == errSecSuccess &&
                     SecTrustSetAnchorCertificates(trust, (__bridge CFArrayRef)@[chain.firstObject]) == errSecSuccess &&
                     SecTrustSetAnchorCertificatesOnly(trust, true) == errSecSuccess &&
                     SecTrustEvaluateWithError(trust, NULL);
        CFRelease(policy);
        if (valid) {
            finish(NSURLSessionAuthChallengeUseCredential, [NSURLCredential credentialForTrust:trust]);
            return;
        }
    }
    finish(NSURLSessionAuthChallengeCancelAuthenticationChallenge, nil);
}

- (void)webView:(WKWebView *)web didFinishNavigation:(WKNavigation *)navigation {
    if (!self.pin && [self matches:web.URL]) {
        [NSUserDefaults.standardUserDefaults setObject:self.origin.absoluteString forKey:savedOrigin];
    }
}

- (void)showError:(NSError *)error {
    if (error.code == NSURLErrorCancelled || self.window.attachedSheet) return;
    NSAlert *alert = [NSAlert new];
    alert.messageText = @"Could not load the server";
    alert.informativeText = error.localizedDescription;
    [alert addButtonWithTitle:@"Close"];
    [alert beginSheetModalForWindow:self.window completionHandler:^(NSModalResponse result) {
        [self.window close];
    }];
}

- (void)webView:(WKWebView *)web didFailNavigation:(WKNavigation *)nav withError:(NSError *)error {
    [self showError:error];
}

- (void)webView:(WKWebView *)web didFailProvisionalNavigation:(WKNavigation *)nav withError:(NSError *)error {
    [self showError:error];
}
@end

int32_t loom_server_prompt(uint8_t *address, size_t capacity, uint64_t *length) {
    *length = 0;
    if (!NSThread.isMainThread) return -1;
    if (viewer) {
        [viewer.window makeKeyAndOrderFront:nil];
        return 0;
    }
    NSAlert *alert = [NSAlert new];
    alert.messageText = @"Connect to LoomTV";
    alert.informativeText = @"Use the library running in LoomTV Electron on this Mac or enter a server address.";
    NSTextField *field = [[NSTextField alloc] initWithFrame:NSMakeRect(0, 0, 350, 24)];
    field.placeholderString = @"https://media.example.com";
    field.stringValue = [NSUserDefaults.standardUserDefaults stringForKey:savedOrigin] ?: @"";
    alert.accessoryView = field;
    [alert addButtonWithTitle:@"Connect to address"];
    [alert addButtonWithTitle:@"Use this Mac"];
    [alert addButtonWithTitle:@"Cancel"];
    alert.window.initialFirstResponder = field;
    NSModalResponse action = [alert runModal];
    if (action == NSAlertSecondButtonReturn) return 1;
    if (action != NSAlertFirstButtonReturn) return 0;
    NSString *text = [field.stringValue stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet];
    NSData *data = [text dataUsingEncoding:NSUTF8StringEncoding];
    *length = data.length;
    if (data.length && data.length <= capacity) [data getBytes:address length:data.length];
    return 2;
}

int32_t loom_open_server(const uint8_t *address, size_t length) {
    if (!NSThread.isMainThread || viewer) return -1;
    NSURL *origin;
    NSData *pin = nil;
    if (length) {
        origin = serverOrigin([[NSString alloc] initWithBytes:address length:length encoding:NSUTF8StringEncoding]);
        if (!origin) return 2;
    } else {
        NSDictionary *endpoint = desktopEndpoint();
        if (!endpoint) return 1;
        origin = serverOrigin(endpoint[@"origin"]);
        if (![origin.host isEqual:@"127.0.0.1"] || !origin.port) return 3;
        NSString *pem = endpoint[@"certificatePem"];
        NSString *encoded = [[pem stringByReplacingOccurrencesOfString:@"-----BEGIN CERTIFICATE-----" withString:@""]
                             stringByReplacingOccurrencesOfString:@"-----END CERTIFICATE-----" withString:@""];
        pin = [[NSData alloc] initWithBase64EncodedString:encoded options:NSDataBase64DecodingIgnoreUnknownCharacters];
        if (!pin.length) return 3;
    }
    viewer = [LoomServerViewer new];
    viewer.origin = origin;
    viewer.pin = pin;
    NSWindow *window = [[NSWindow alloc] initWithContentRect:NSMakeRect(0, 0, 1080, 720)
        styleMask:NSWindowStyleMaskTitled | NSWindowStyleMaskClosable | NSWindowStyleMaskMiniaturizable |
                  NSWindowStyleMaskResizable backing:NSBackingStoreBuffered defer:NO];
    viewer.window = window;
    window.releasedWhenClosed = NO;
    window.delegate = viewer;
    window.title = [@"LoomTV • " stringByAppendingString:pin ? @"This Mac" : origin.host];
    window.appearance = [NSAppearance appearanceNamed:NSAppearanceNameDarkAqua];
    window.contentMinSize = NSMakeSize(640, 400);
    WKWebViewConfiguration *configuration = [WKWebViewConfiguration new];
    configuration.websiteDataStore = WKWebsiteDataStore.nonPersistentDataStore;
    WKWebView *web = [[WKWebView alloc] initWithFrame:window.contentView.bounds configuration:configuration];
    web.navigationDelegate = viewer;
    window.contentView = web;
    [window center];
    [window makeKeyAndOrderFront:nil];
    [web loadRequest:[NSURLRequest requestWithURL:[NSURL URLWithString:@"/app/" relativeToURL:origin].absoluteURL]];
    return 0;
}
