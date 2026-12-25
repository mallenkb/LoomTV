#pragma once
#import <Foundation/Foundation.h>
#import <Security/Security.h>

// Restrict credential lookup to the built-in providers. Add-on and server
// requests never receive an API key. Do not use data supplied by a manifest.
static inline NSDictionary *LoomKeyQuery(NSString *provider) {
    if (!([provider isEqual:@"tmdb"] || [provider isEqual:@"omdb"] || [provider isEqual:@"tvdb"] ||
          [provider isEqual:@"fanart"] || [provider isEqual:@"mdblist"])) return nil;
    return @{(__bridge id)kSecClass: (__bridge id)kSecClassGenericPassword,
             (__bridge id)kSecAttrService: @"org.loomtv.blood.metadata",
             (__bridge id)kSecAttrAccount: provider};
}

static inline NSString *LoomReadKey(NSString *provider) {
    NSDictionary *base = LoomKeyQuery(provider);
    if (!base) return nil;
    NSMutableDictionary *query = [base mutableCopy];
    query[(__bridge id)kSecReturnData] = @YES;
    query[(__bridge id)kSecMatchLimit] = (__bridge id)kSecMatchLimitOne;
    CFTypeRef result = NULL;
    if (SecItemCopyMatching((__bridge CFDictionaryRef)query, &result) != errSecSuccess) return nil;
    NSData *data = CFBridgingRelease(result);
    if (![data isKindOfClass:NSData.class]) return nil;
    return [[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding];
}
