#pragma once
#include <fcntl.h>
#include <sys/stat.h>
#include <unistd.h>
#import <Foundation/Foundation.h>
#import <Security/Security.h>

// Hidden runs keep test credentials in their own state folder. Real installs
// never set this, and it works only together with a separate state folder.
static inline BOOL LoomTestVault(void) {
#if defined(LOOM_TESTING)
    NSDictionary *env = NSProcessInfo.processInfo.environment;
    return [env[@"LOOMTV_TEST_VAULT"] isEqual:@"1"] && [env[@"XDG_STATE_HOME"] isAbsolutePath];
#else
    return NO;
#endif
}

// Restrict credential lookup to the built-in providers. Add-on and server
// requests never receive an API key. Do not use data supplied by a manifest.
static inline NSDictionary *LoomKeyQuery(NSString *provider) {
    if (!([provider isEqual:@"tmdb"] || [provider isEqual:@"omdb"] || [provider isEqual:@"tvdb"] ||
          [provider isEqual:@"fanart"] || [provider isEqual:@"mdblist"])) return nil;
    return @{(__bridge id)kSecClass: (__bridge id)kSecClassGenericPassword,
             (__bridge id)kSecAttrService: @"org.loomtv.blood.metadata",
             (__bridge id)kSecAttrAccount: provider};
}

// Parse a single allowlisted setting, without exporting any process variables.
static inline NSString *LoomFileKey(NSString *provider) {
    NSString *name = @{@"tmdb":@"TMDB_API_KEY", @"tvdb":@"TVDB_API_KEY", @"omdb":@"OMDB_API_KEY",
                       @"fanart":@"FANART_API_KEY", @"mdblist":@"MDBLIST_API_KEY"}[provider];
    if (!name) return nil;
    NSString *root = NSProcessInfo.processInfo.environment[@"XDG_STATE_HOME"];
    if (!root.isAbsolutePath) root = [NSHomeDirectory() stringByAppendingPathComponent:@".local/state"];
    NSString *path = [root stringByAppendingPathComponent:@"loomtv-blood/.env"];
    int fd = open(path.fileSystemRepresentation, O_RDONLY | O_NOFOLLOW | O_CLOEXEC | O_NONBLOCK);
    if (fd < 0) return nil;
    struct stat st;
    char buffer[16385];
    ssize_t count = -1;
    if (!fstat(fd, &st) && S_ISREG(st.st_mode) && st.st_uid == geteuid() && st.st_nlink == 1 &&
        !(st.st_mode & 077) && st.st_size > 0 && st.st_size < (off_t)sizeof(buffer)) {
        count = read(fd, buffer, sizeof(buffer));
    }
    close(fd);
    if (count <= 0 || count != st.st_size) return nil;
    NSString *contents = [[NSString alloc] initWithBytes:buffer length:(NSUInteger)count encoding:NSUTF8StringEncoding];
    NSCharacterSet *spaces = NSCharacterSet.whitespaceCharacterSet;
    for (NSString *line in [contents componentsSeparatedByCharactersInSet:NSCharacterSet.newlineCharacterSet]) {
        NSUInteger split = [line rangeOfString:@"="].location;
        if (split == NSNotFound || ![[[line substringToIndex:split] stringByTrimmingCharactersInSet:spaces] isEqual:name]) continue;
        NSString *value = [[line substringFromIndex:split + 1] stringByTrimmingCharactersInSet:spaces];
        if (value.length >= 2 && ([value hasPrefix:@"\""] || [value hasPrefix:@"'"]) &&
            [value characterAtIndex:0] == [value characterAtIndex:value.length - 1])
            value = [value substringWithRange:NSMakeRange(1, value.length - 2)];
        return [value rangeOfString:@"^[A-Za-z0-9._-]{1,2048}$" options:NSRegularExpressionSearch].location == NSNotFound ? nil : value;
    }
    return nil;
}

static inline NSString *LoomReadKey(NSString *provider) {
    NSDictionary *base = LoomKeyQuery(provider);
    if (!base) return nil;
    NSString *local = LoomFileKey(provider);
    if (local) return local;
    if (LoomTestVault()) return nil;
    NSMutableDictionary *query = [base mutableCopy];
    query[(__bridge id)kSecReturnData] = @YES;
    query[(__bridge id)kSecMatchLimit] = (__bridge id)kSecMatchLimitOne;
    CFTypeRef result = NULL;
    if (SecItemCopyMatching((__bridge CFDictionaryRef)query, &result) != errSecSuccess) return nil;
    NSData *data = CFBridgingRelease(result);
    if (![data isKindOfClass:NSData.class]) return nil;
    return [[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding];
}

// Reads a key without letting the system credential store show a prompt.
static inline NSString *LoomReadKeyQuietly(NSString *provider) {
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wdeprecated-declarations"
    Boolean allowed = true;
    SecKeychainGetUserInteractionAllowed(&allowed);
    SecKeychainSetUserInteractionAllowed(false);
    NSString *key = LoomReadKey(provider);
    SecKeychainSetUserInteractionAllowed(allowed);
#pragma clang diagnostic pop
    return key;
}
