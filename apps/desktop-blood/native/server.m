#import "form_input.h"
#import <Security/Security.h>
#import <WebKit/WebKit.h>
#include <fcntl.h>
#include <sys/stat.h>
#include <sys/file.h>
#include <errno.h>
#include <arpa/inet.h>
#include <ifaddrs.h>
#include <net/if.h>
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
    parts.scheme = @"https";
    parts.host = parts.host.lowercaseString;
    if (parts.port.integerValue == 443) parts.port = nil;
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
    if (data.length != (NSUInteger)file.st_size) return nil;
    id endpoint = [NSJSONSerialization JSONObjectWithData:data options:0 error:nil];
    if (![endpoint isKindOfClass:NSDictionary.class] || ![endpoint[@"version"] isEqual:@1] ||
        ![endpoint[@"origin"] isKindOfClass:NSString.class] ||
        ![endpoint[@"certificatePem"] isKindOfClass:NSString.class]) return nil;
    return endpoint;
}

static NSInteger port(NSURL *url) { return url.port ? url.port.integerValue : 443; }

@interface LoomServerViewer : NSObject <WKNavigationDelegate, WKUIDelegate, NSWindowDelegate>
@property(nonatomic, strong) NSWindow *window;
@property(nonatomic, strong) NSURL *origin;
@property(nonatomic, strong) NSData *pin;
@end

static LoomServerViewer *viewer;
static LoomServerViewer *localViewer;
static NSTask *service;
static NSPipe *lifetime;
static NSPipe *handshake;
static NSMutableData *frame;
static NSURL *localOrigin;
static NSString *boundHost;
static NSString *fingerprint;
static NSData *localPin;
static NSString *localClaim;
static WKWebsiteDataStore *localSession;
static int profileLock = -1;
static int32_t serverState;
static NSTimeInterval startupDeadline;
static NSTimeInterval stopDeadline;
static NSString *const browseFolder = @"LoomBloodServerMediaRoot";


// Each published snapshot belongs to one viewer window and one selection.
// Switching profiles invalidates even an outstanding asynchronous response.
static __weak LoomServerViewer *catalogViewer;
static uint64_t catalogEpoch = 1;
static NSData *catalogJSON;
static BOOL catalogPending;

static void clearCatalog(LoomServerViewer *next) {
    catalogViewer = next;
    catalogJSON = nil;
    catalogPending = NO;
    catalogEpoch++;
}

static BOOL viewerPath(NSURL *url) {
    return [url.path isEqual:@"/app"] || [url.path isEqual:@"/app/"];
}

@interface ProfileObserver : NSObject <WKScriptMessageHandler>
@end

@implementation ProfileObserver
- (void)userContentController:(WKUserContentController *)controller didReceiveScriptMessage:(WKScriptMessage *)message {
    if (message.frameInfo.mainFrame && message.webView == catalogViewer.window.contentView) {
        clearCatalog(catalogViewer);
    }
}
@end

static void observeProfile(WKWebViewConfiguration *config) {
    NSString *watch = @"const app = document.getElementById('appView'), active = document.getElementById('activeProfile');"
                       "if (app && active) {"
                       "let last = app.className + active.textContent;"
                       "const observer = new MutationObserver(() => {"
                       "  const next = app.className + active.textContent;"
                       "  if (next !== last) { last = next; window.loomScope = null;"
                       "    window.webkit.messageHandlers.changed.postMessage(true); }"
                       "});"
                       "observer.observe(app,{attributeFilter:['class']});"
                       "observer.observe(active,{childList:true,subtree:true,characterData:true});"
                       "}";
    WKContentWorld *world = WKContentWorld.defaultClientWorld;
    [config.userContentController addScriptMessageHandler:[ProfileObserver new] contentWorld:world name:@"changed"];
    [config.userContentController addUserScript:[[WKUserScript alloc] initWithSource:watch
        injectionTime:WKUserScriptInjectionTimeAtDocumentEnd forMainFrameOnly:YES inContentWorld:world]];
}

@implementation LoomServerViewer
- (void)windowDidBecomeKey:(NSNotification *)notification {
    WKWebView *web = (WKWebView *)self.window.contentView;
    if (catalogViewer != self && viewerPath(web.URL) && [self matches:web.URL]) clearCatalog(self);
}

- (void)webView:(WKWebView *)web didStartProvisionalNavigation:(WKNavigation *)navigation {
    if (self == catalogViewer) clearCatalog(nil);
}

- (void)webViewWebContentProcessDidTerminate:(WKWebView *)web {
    if (self == catalogViewer) clearCatalog(nil);
}

- (void)windowWillClose:(NSNotification *)notification {
    if (self == catalogViewer) clearCatalog(nil);
    WKWebView *web = (WKWebView *)self.window.contentView;
    web.navigationDelegate = nil;
    [web stopLoading];
    self.window.contentView = nil;
    if (viewer == self) viewer = nil;
    if (localViewer == self) localViewer = nil;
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
        NSString *host = [self.origin.host isEqual:@"127.0.0.1"] ? @"localhost" : self.origin.host;
        SecPolicyRef policy = SecPolicyCreateSSL(true, (__bridge CFStringRef)host);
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
    if (viewerPath(web.URL) && [self matches:web.URL]) clearCatalog(self);
    if (self == localViewer && [self matches:web.URL] &&
        ([web.URL.path isEqual:@"/setup"] || [web.URL.path isEqual:@"/setup/"]) && localClaim) {
        // Supply the one-time claim only to the pinned bundled server's setup form.
        // Keep it out of script source, URLs, local storage and the page's JS world.
        NSString *fill = @"if (location.origin !== originURL || location.pathname !== '/setup/') return;"
                          "const field = document.getElementById('bootstrapSecret');"
                          "if (!field) return;"
                          "const fill = () => { if (!field.disabled && !field.value) field.value = claim; };"
                          "const watch = new MutationObserver(() => { fill(); if (!field.disabled) watch.disconnect(); });"
                          "if (field.disabled) watch.observe(field, {attributes:true, attributeFilter:['disabled']});"
                          "else fill();";
        [web callAsyncJavaScript:fill arguments:@{@"originURL": self.origin.absoluteString, @"claim": localClaim}
                         inFrame:nil inContentWorld:WKContentWorld.defaultClientWorld completionHandler:nil];
    }
    if (!self.pin && [self matches:web.URL]) {
        [NSUserDefaults.standardUserDefaults setObject:self.origin.absoluteString forKey:savedOrigin];
    }
}

- (void)webView:(WKWebView *)web runJavaScriptConfirmPanelWithMessage:(NSString *)message
    initiatedByFrame:(WKFrameInfo *)frameInfo completionHandler:(void (^)(BOOL))finish {
    if (!LoomCanPresentForm() || !self.window.isKeyWindow || ![self matches:frameInfo.request.URL] ||
        self.window.attachedSheet) { finish(NO); return; }
    NSAlert *alert = [NSAlert new];
    alert.messageText = self.window.title;
    alert.informativeText = message;
    [alert addButtonWithTitle:@"Cancel"];
    [alert addButtonWithTitle:@"Continue"];
    [alert beginSheetModalForWindow:self.window completionHandler:^(NSModalResponse result) {
        finish(result == NSAlertSecondButtonReturn);
    }];
}

- (void)showError:(NSError *)error {
    if (error.code == NSURLErrorCancelled || self.window.attachedSheet) return;
    if (!LoomCanPresentForm() || !self.window.isKeyWindow) {
        self.window.title = @"Could not load the server";
        return;
    }
    NSAlert *alert = [NSAlert new];
    alert.messageText = @"Could not load the server";
    alert.informativeText = error.localizedDescription;
    [alert addButtonWithTitle:@"Close"];
    [alert beginSheetModalForWindow:self.window completionHandler:^(NSModalResponse result) {
        (void)result;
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
    if (!LoomCanPresentForm()) return 0;
    if (viewer) {
        [viewer.window makeKeyAndOrderFront:nil];
        return 0;
    }
    NSAlert *alert = [NSAlert new];
    alert.messageText = @"Connect to LoomTV";
    alert.informativeText = @"Enter a server address or open the library running in LoomTV Electron.";
    NSTextField *field = [[LoomFormField alloc] initWithFrame:NSMakeRect(0, 0, 350, 24)];
    field.placeholderString = @"https://media.example.com";
    field.accessibilityLabel = @"Server address";
    field.stringValue = [NSUserDefaults.standardUserDefaults stringForKey:savedOrigin] ?: @"";
    alert.accessoryView = field;
    [alert addButtonWithTitle:@"Connect to address"];
    [alert addButtonWithTitle:@"Use Electron"];
    [alert addButtonWithTitle:@"Cancel"];
    alert.window.initialFirstResponder = field;
    while (NSApp.isActive) {
        NSModalResponse action = [alert runModal];
        if (action == NSAlertSecondButtonReturn) return 1;
        if (action != NSAlertFirstButtonReturn) break;
        NSString *text = [field.stringValue stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet];
        NSURL *origin = serverOrigin(text);
        NSData *data = [origin.absoluteString dataUsingEncoding:NSUTF8StringEncoding];
        if (data.length && data.length <= capacity) {
            *length = data.length;
            [data getBytes:address length:data.length];
            return 2;
        }
        alert.informativeText = @"Use an HTTPS server address and optional port. Leave out paths, credentials and query parameters.";
    }
    return 0;
}

static LoomServerViewer *showViewer(NSURL *origin, NSData *pin, BOOL local) {
    LoomServerViewer *client = [LoomServerViewer new];
    client.origin = origin;
    client.pin = pin;
    NSWindow *window = [[NSWindow alloc] initWithContentRect:NSMakeRect(0, 0, 1080, 720)
        styleMask:NSWindowStyleMaskTitled | NSWindowStyleMaskClosable | NSWindowStyleMaskMiniaturizable |
                  NSWindowStyleMaskResizable backing:NSBackingStoreBuffered defer:NO];
    client.window = window;
    window.releasedWhenClosed = NO;
    window.delegate = client;
    window.title = [@"LoomTV • " stringByAppendingString:(local ? @"Local server" : (pin ? @"Electron" : origin.host))];
    window.appearance = [NSAppearance appearanceNamed:NSAppearanceNameDarkAqua];
    window.contentMinSize = NSMakeSize(640, 400);
    WKWebViewConfiguration *configuration = [WKWebViewConfiguration new];
    observeProfile(configuration);
    if (local && !localSession) localSession = WKWebsiteDataStore.nonPersistentDataStore;
    configuration.websiteDataStore = local ? localSession : WKWebsiteDataStore.nonPersistentDataStore;
    WKWebView *web = [[WKWebView alloc] initWithFrame:window.contentView.bounds configuration:configuration];
    web.navigationDelegate = client;
    web.UIDelegate = client;
    window.contentView = web;
    [window center];
    return client;
}

static void loadPage(LoomServerViewer *client, NSString *path) {
    WKWebView *web = (WKWebView *)client.window.contentView;
    NSURL *url = [NSURL URLWithString:path relativeToURL:client.origin].absoluteURL;
    [web loadRequest:[NSURLRequest requestWithURL:url]];
    [client.window makeKeyAndOrderFront:nil];
}

int32_t loom_open_server(const uint8_t *address, size_t length) {
    if (!LoomCanPresentForm() || viewer) return -1;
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
    viewer = showViewer(origin, pin, NO);
    loadPage(viewer, @"/app/");
    return 0;
}

// The native shell owns the sidecar. No credentials, control files or ports
// are shared with Electron. The child signals readiness via an anonymous pipe.
enum { Idle, Starting, Ready, Stopping, Failed, Missing, Busy, Shared, NoAddress, NeedsOwner, InvalidCertificate };

static NSString *choosePrivateAddress(void) {
    struct ifaddrs *interfaces = NULL;
    if (getifaddrs(&interfaces)) { serverState = NoAddress; return nil; }
    NSPopUpButton *picker = [[NSPopUpButton alloc] initWithFrame:NSMakeRect(0, 0, 300, 28) pullsDown:NO];
    for (struct ifaddrs *it = interfaces; it; it = it->ifa_next) {
        if (!it->ifa_addr || it->ifa_addr->sa_family != AF_INET ||
            !(it->ifa_flags & IFF_UP) || !(it->ifa_flags & IFF_RUNNING) ||
            it->ifa_flags & (IFF_LOOPBACK | IFF_POINTOPOINT) || strncmp(it->ifa_name, "en", 2)) continue;
        struct in_addr addr = ((struct sockaddr_in *)it->ifa_addr)->sin_addr;
        uint32_t ip = ntohl(addr.s_addr);
        if ((ip >> 24) != 10 && (ip >> 20) != 0xac1 && (ip >> 16) != 0xc0a8) continue;
        char text[INET_ADDRSTRLEN];
        if (inet_ntop(AF_INET, &addr, text, sizeof(text))) [picker addItemWithTitle:@(text)];
    }
    freeifaddrs(interfaces);
    if (!picker.numberOfItems) { serverState = NoAddress; return nil; }
    NSAlert *alert = [NSAlert new];
    alert.messageText = @"Share on this network until the server stops?";
    alert.informativeText = @"Devices that can reach this address can open the HTTPS sign-in page. Existing account permissions apply. Only share on a network you trust.";
    alert.accessoryView = picker;
    [alert addButtonWithTitle:@"Cancel"];
    [alert addButtonWithTitle:@"Start on LAN"];
    return [alert runModal] == NSAlertSecondButtonReturn ? picker.titleOfSelectedItem : nil;
}

static void connectionInfo(void) {
    NSAlert *alert = [NSAlert new];
    alert.messageText = @"Server connection";
    alert.informativeText = @"Check the SHA-256 certificate fingerprint on the connecting device before signing in.";
    NSTextField *details = [NSTextField wrappingLabelWithString:
        [NSString stringWithFormat:@"%@\n\n%@", localOrigin.absoluteString, fingerprint]];
    details.selectable = YES;
    details.frame = NSMakeRect(0, 0, 390, 90);
    alert.accessoryView = details;
    [alert runModal];
}

static void releaseServer(int32_t result) {
    [localViewer.window close];
    localSession = nil;
    localClaim = nil;
    localOrigin = nil;
    fingerprint = nil;
    boundHost = nil;
    localPin = nil;
    lifetime = nil;
    handshake = nil;
    frame = nil;
    service = nil;
    if (profileLock >= 0) close(profileLock);
    profileLock = -1;
    serverState = result;
}

static void requestStop(void) {
    [localViewer.window close];
    if (!service || serverState == Stopping) return;
    [lifetime.fileHandleForWriting closeAndReturnError:nil];
    stopDeadline = NSProcessInfo.processInfo.systemUptime + 9.0;
    serverState = Stopping;
}

static void startServer(BOOL share) {
    if (service) return;
    NSURL *bundle = NSBundle.mainBundle.bundleURL;
    NSURL *node = [bundle URLByAppendingPathComponent:@"Contents/Helpers/loom-node"];
    NSURL *entry = [NSBundle.mainBundle.resourceURL URLByAppendingPathComponent:@"Server/start.mjs"];
    NSFileManager *fs = NSFileManager.defaultManager;
    if (![fs isExecutableFileAtPath:node.path] || ![fs isReadableFileAtPath:entry.path]) {
        serverState = Missing;
        return;
    }
    NSString *host = share ? choosePrivateAddress() : @"127.0.0.1";
    if (!host) return;
    NSString *home = NSHomeDirectory();
    NSString *dir = [home stringByAppendingPathComponent:@"Library/Application Support/LoomTV Blood/Server"];
    if (![fs createDirectoryAtPath:dir withIntermediateDirectories:YES
                        attributes:@{NSFilePosixPermissions: @0700} error:nil]) {
        serverState = Failed;
        return;
    }
    NSString *lock = [dir stringByAppendingPathComponent:@"host.lock"];
    profileLock = open(lock.fileSystemRepresentation, O_CREAT | O_RDWR | O_CLOEXEC | O_NOFOLLOW, 0600);
    if (profileLock < 0) { serverState = Failed; return; }
    if (flock(profileLock, LOCK_EX | LOCK_NB)) { releaseServer(Busy); return; }

    service = [NSTask new];
    service.executableURL = node;
    NSString *folder = [NSUserDefaults.standardUserDefaults stringForKey:browseFolder];
    boundHost = host;
    service.arguments = @[entry.path, folder ?: @"", host];
    service.environment = @{@"HOME": home, @"TMPDIR": NSTemporaryDirectory(),
                            @"PATH": @"/usr/bin:/bin:/opt/homebrew/bin:/usr/local/bin"};
    service.currentDirectoryURL = [NSURL fileURLWithPath:dir isDirectory:YES];
    lifetime = [NSPipe pipe];
    handshake = [NSPipe pipe];
    service.standardInput = lifetime;
    service.standardOutput = handshake;
    service.standardError = NSFileHandle.fileHandleWithNullDevice;
    frame = [NSMutableData data];
    int fd = handshake.fileHandleForReading.fileDescriptor;
    if (fcntl(fd, F_SETFL, O_NONBLOCK) < 0 || ![service launchAndReturnError:nil]) {
        releaseServer(Failed);
        return;
    }
    startupDeadline = NSProcessInfo.processInfo.systemUptime + 30.0;
    serverState = Starting;
}

int32_t loom_server_poll(void) {
    if (!service) return serverState;
    if (!service.running) {
        int32_t result = Failed;
        if (serverState == Stopping && service.terminationStatus == 0) result = Idle;
        if (service.terminationReason == NSTaskTerminationReasonExit) {
            if (service.terminationStatus == 20) result = NoAddress;
            if (service.terminationStatus == 21) result = NeedsOwner;
            if (service.terminationStatus == 22) result = InvalidCertificate;
        }
        releaseServer(result);
        return serverState;
    }
    if (serverState == Stopping && NSProcessInfo.processInfo.systemUptime > stopDeadline) {
        [service terminate];
        stopDeadline = NSProcessInfo.processInfo.systemUptime + 2.0;
    }
    if (serverState != Starting) return serverState;
    uint8_t buffer[4096];
    ssize_t n = read(handshake.fileHandleForReading.fileDescriptor, buffer, sizeof(buffer));
    if (n < 0 && (errno == EAGAIN || errno == EINTR) &&
        NSProcessInfo.processInfo.systemUptime < startupDeadline) return Starting;
    if (n > 0 && frame.length + n <= 16384) {
        [frame appendBytes:buffer length:n];
        if (buffer[n - 1] != '\n') return Starting;
        id info = [NSJSONSerialization JSONObjectWithData:frame options:0 error:nil];
        frame = nil;
        if ([info isKindOfClass:NSDictionary.class] && [info[@"port"] isKindOfClass:NSNumber.class] &&
            [info[@"leaf"] isKindOfClass:NSString.class] && [info[@"fingerprint"] isKindOfClass:NSString.class]) {
            BOOL localOnly = [boundHost isEqual:@"127.0.0.1"];
            localOrigin = serverOrigin([NSString stringWithFormat:@"https://%@:%@", boundHost, info[@"port"]]);
            fingerprint = info[@"fingerprint"];
            localPin = [[NSData alloc] initWithBase64EncodedString:info[@"leaf"] options:0];
            localClaim = localOnly && [info[@"claim"] isKindOfClass:NSString.class] ? info[@"claim"] : nil;
            if (localOrigin && localPin.length && (!localOnly || localClaim.length == 64)) {
                localSession = WKWebsiteDataStore.nonPersistentDataStore;
                serverState = localOnly ? Ready : Shared;
                return serverState;
            }
        }
    }
    requestStop();
    return Stopping;
}

void loom_server_control(int32_t command) {
    if (command != 1 && command != 2 && !LoomCanPresentForm()) return;
    if (command == 1 || command == 5) { startServer(command == 5); return; }
    if (command == 2) { requestStop(); return; }
    int32_t state = loom_server_poll();
    if (state != Ready && state != Shared) return;
    if (command == 6) { connectionInfo(); return; }
    if (!localViewer) localViewer = showViewer(localOrigin, localPin, YES);
    loadPage(localViewer, command == 3 ? @"/admin/" : @"/app/");
}

void loom_server_folder(const uint8_t *bytes, size_t length) {
    if (service) return;
    NSString *path = [[NSString alloc] initWithBytes:bytes length:length encoding:NSUTF8StringEncoding];
    if (path.isAbsolutePath) [NSUserDefaults.standardUserDefaults setObject:path forKey:browseFolder];
}

uint64_t loom_server_root(uint8_t *bytes, size_t capacity) {
    NSString *value = serverState == Shared ? localOrigin.absoluteString :
        [NSUserDefaults.standardUserDefaults stringForKey:browseFolder];
    NSData *path = [value dataUsingEncoding:NSUTF8StringEncoding];
    if (!path.length || path.length > capacity) return 0;
    [path getBytes:bytes length:path.length];
    return path.length;
}

void loom_server_shutdown(void) {
    [viewer.window close];
    requestStop();
}

uint64_t loom_server_epoch(void) { return catalogEpoch; }

uint64_t loom_server_snapshot(uint8_t *data, size_t capacity) {
    const size_t n = catalogJSON.length;
    if (n && n <= capacity) [catalogJSON getBytes:data length:n];
    return n;
}

int32_t loom_server_sync(int32_t op, const uint8_t *payload, size_t length) {
    if (op == -1) {
        [viewer.window close];
        [localViewer.window close];
        localSession = nil;
        clearCatalog(nil);
        return 1;
    }
    LoomServerViewer *client = catalogViewer;
    WKWebView *web = (WKWebView *)client.window.contentView;
    if (!client || !viewerPath(web.URL) || ![client matches:web.URL]) return 0;
    if (catalogPending) return 2;
    if (op < 0 || op > 5 || length > 16384) return 0;
    NSURL *path = [NSBundle.mainBundle.resourceURL URLByAppendingPathComponent:@"Server/sync.js"];
    NSString *script = [NSString stringWithContentsOfURL:path encoding:NSUTF8StringEncoding error:nil];
    if (!script.length) return 0;
    NSDictionary *request = length ? [NSJSONSerialization JSONObjectWithData:[NSData dataWithBytes:payload length:length]
        options:0 error:nil] : @{};
    if (![request isKindOfClass:NSDictionary.class]) return 0;
    const uint64_t generation = catalogEpoch;
    catalogPending = YES;
    if (op == 4 && LoomCanPresentForm()) [client.window makeKeyAndOrderFront:nil];
    [web callAsyncJavaScript:[script stringByAppendingString:@"\nreturn await syncProfile(originURL, operation, input);"]
                   arguments:@{@"originURL":client.origin.absoluteString, @"operation":@(op), @"input":request}
                     inFrame:nil inContentWorld:WKContentWorld.defaultClientWorld
           completionHandler:^(id result, NSError *error) {
        if (generation != catalogEpoch || client != catalogViewer) return;
        NSData *json = !error && [result isKindOfClass:NSDictionary.class] ?
            [NSJSONSerialization dataWithJSONObject:result options:0 error:nil] : nil;
        if (json.length > 16 * 1024 * 1024) catalogJSON = [@"{\"issue\":7}" dataUsingEncoding:NSUTF8StringEncoding];
        else catalogJSON = json.length ? json : [@"{\"issue\":2}" dataUsingEncoding:NSUTF8StringEncoding];
        catalogPending = NO;
        catalogEpoch++;
    }];
    return 1;
}
