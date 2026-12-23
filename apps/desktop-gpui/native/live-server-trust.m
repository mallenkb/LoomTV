#import <Foundation/Foundation.h>
#import <Security/Security.h>
#import <WebKit/WebKit.h>
#import <objc/runtime.h>
#include <stdbool.h>
#include <stdint.h>

// Keep Wry's navigation, IPC and page-load handlers as the delegate for all
// other messages. Each WebView has a separate allowed host, port and leaf.
@interface LoomDesktopTrustDelegate : NSObject <WKNavigationDelegate>
@property(nonatomic, strong) id<WKNavigationDelegate> downstream;
@property(nonatomic, copy) NSString *host;
@property(nonatomic) NSInteger port;
@property(nonatomic) NSTimeInterval validFrom;
@property(nonatomic) NSTimeInterval validTo;
@property(nonatomic, copy) NSData *leaf;
@end

@implementation LoomDesktopTrustDelegate
- (BOOL)respondsToSelector:(SEL)selector {
    return [super respondsToSelector:selector] || [self.downstream respondsToSelector:selector];
}
- (id)forwardingTargetForSelector:(SEL)selector {
    return [self.downstream respondsToSelector:selector] ? self.downstream : [super forwardingTargetForSelector:selector];
}
- (void)webView:(WKWebView *)webView didReceiveAuthenticationChallenge:(NSURLAuthenticationChallenge *)challenge
    completionHandler:(void (^)(NSURLSessionAuthChallengeDisposition, NSURLCredential *))completion {
    NSURLProtectionSpace *space = challenge.protectionSpace;
    if (![space.authenticationMethod isEqualToString:NSURLAuthenticationMethodServerTrust]
        || ![space.host isEqualToString:self.host] || space.port != self.port || ![space.protocol isEqualToString:@"https"]) {
        completion(NSURLSessionAuthChallengePerformDefaultHandling, nil);
        return;
    }
    SecTrustRef trust = space.serverTrust;
    SecCertificateRef leaf = trust ? SecTrustGetCertificateAtIndex(trust, 0) : NULL;
    NSData *bytes = leaf ? CFBridgingRelease(SecCertificateCopyData(leaf)) : nil;
    const NSTimeInterval now = [NSDate date].timeIntervalSince1970;
    if (now >= self.validFrom && now <= self.validTo && [self.leaf isEqualToData:bytes]) {
        // The installation binds the certificate to its loopback origin. Older
        // certificates identify "localhost" rather than its numeric address.
        SecPolicyRef policy = SecPolicyCreateSSL(true, NULL);
        const BOOL valid = SecTrustSetPolicies(trust, policy) == errSecSuccess
            && SecTrustSetAnchorCertificates(trust, (__bridge CFArrayRef)@[(__bridge id)leaf]) == errSecSuccess
            && SecTrustSetAnchorCertificatesOnly(trust, true) == errSecSuccess
            && SecTrustEvaluateWithError(trust, NULL);
        CFRelease(policy);
        if (valid) {
            completion(NSURLSessionAuthChallengeUseCredential, [NSURLCredential credentialForTrust:trust]);
            return;
        }
    }
    completion(NSURLSessionAuthChallengeCancelAuthenticationChallenge, nil);
}
@end

static char delegateKey;
bool loom_trust_desktop_server(void *view, const char *host, uint16_t port, const uint8_t *leaf, size_t size,
                               uint64_t validFrom, uint64_t validTo) {
    WKWebView *web = (__bridge WKWebView *)view;
    if (!web || !web.navigationDelegate || !host || !port || !size) return false;
    LoomDesktopTrustDelegate *proxy = [LoomDesktopTrustDelegate new];
    proxy.host = [NSString stringWithUTF8String:host];
    proxy.port = port;
    proxy.validFrom = validFrom;
    proxy.validTo = validTo;
    proxy.leaf = [NSData dataWithBytes:leaf length:size];
    proxy.downstream = web.navigationDelegate;
    objc_setAssociatedObject(web, &delegateKey, proxy, OBJC_ASSOCIATION_RETAIN_NONATOMIC);
    web.navigationDelegate = proxy;
    return true;
}
