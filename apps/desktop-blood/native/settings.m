#import "form_input.h"
#import <UniformTypeIdentifiers/UniformTypeIdentifiers.h>
#import <Security/Security.h>
#import <LocalAuthentication/LocalAuthentication.h>

void loom_settings_updates(void) {
    @autoreleasepool {
        if (!LoomCanPresentForm()) return;
        NSURL *releases = [NSURL URLWithString:@"https://github.com/mallenkb/LoomTV/releases"];
        if (![NSWorkspace.sharedWorkspace openURL:releases]) {
            NSAlert *alert = [NSAlert new];
            alert.messageText = @"Could not open LoomTV releases in your browser.";
            alert.informativeText = releases.absoluteString;
            [alert runModal];
        }
    }
}

// Keep native entry and file panels on the window's event thread. Blood owns
// all preference data and decides when a change is saved.
uint64_t loom_settings_prompt(uint64_t kind, const uint8_t *seed, size_t seedLength,
                              uint8_t *out, size_t capacity) {
    @autoreleasepool {
        if (!LoomCanPresentForm()) return 0;
        NSString *value;
        if (kind == 2 || kind == 3 || kind == 4) {
            NSSavePanel *panel = kind == 2 ? NSSavePanel.savePanel : NSOpenPanel.openPanel;
            NSMutableArray *types = [NSMutableArray arrayWithObject:UTTypeJSON];
            if (kind == 4) {
                for (NSString *extension in @[@"db", @"sqlite", @"sqlite3"]) {
                    UTType *type = [UTType typeWithFilenameExtension:extension];
                    if (type) [types addObject:type];
                }
            }
            panel.allowedContentTypes = types;
            if (kind == 2) {
                panel.nameFieldStringValue = @"LoomTV profiles.json";
                panel.message = @"The backup includes local folder paths and watch history for every profile.";
                panel.prompt = @"Export";
            } else {
                panel.message = kind == 4 ? @"Choose a trusted LoomTV Electron database backup or profile export."
                                          : @"Choose a LoomTV profiles backup you trust.";
                panel.prompt = @"Choose";
            }
            if ([panel runModal] != NSModalResponseOK || !panel.URL.isFileURL) return 0;
            value = panel.URL.path;
        } else {
            NSAlert *dialog = [NSAlert new];
            NSString *subject = kind == 0 ? @"profile" : @"list";
            dialog.messageText = [NSString stringWithFormat:@"%@ %@", seedLength ? @"Rename" : @"New", subject];
            dialog.informativeText = @"Choose a name up to 40 characters long.";
            NSTextField *field = [[LoomFormField alloc] initWithFrame:NSMakeRect(0, 0, 310, 26)];
            if (seedLength) field.stringValue = [[NSString alloc] initWithBytes:seed length:seedLength encoding:NSUTF8StringEncoding] ?: @"";
            field.placeholderString = kind == 0 ? @"Profile name" : @"List name";
            field.accessibilityLabel = field.placeholderString;
            dialog.accessoryView = field;
            [dialog addButtonWithTitle:seedLength ? @"Rename" : @"Create"];
            [dialog addButtonWithTitle:@"Cancel"];
            dialog.window.initialFirstResponder = field;
            for (;;) {
                if (!NSApp.isActive || [dialog runModal] != NSAlertFirstButtonReturn) return 0;
                value = [field.stringValue stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet];
                if (value.length && value.length <= 40 &&
                    [value rangeOfCharacterFromSet:NSCharacterSet.controlCharacterSet].location == NSNotFound) break;
                dialog.informativeText = @"Enter a name on one line using 1 to 40 characters.";
            }
        }
        NSData *bytes = [value dataUsingEncoding:NSUTF8StringEncoding];
        if (bytes.length == 0 || bytes.length > capacity) return 0;
        memcpy(out, bytes.bytes, bytes.length);
        return bytes.length;
    }
}

uint64_t loom_settings_confirm(const uint8_t *title, size_t titleLength,
                               const uint8_t *message, size_t messageLength) {
    @autoreleasepool {
        if (!LoomCanPresentForm()) return 0;
        NSAlert *alert = [NSAlert new];
        alert.messageText = [[NSString alloc] initWithBytes:title length:titleLength encoding:NSUTF8StringEncoding];
        alert.informativeText = [[NSString alloc] initWithBytes:message length:messageLength encoding:NSUTF8StringEncoding];
        [alert addButtonWithTitle:@"Cancel"];
        [alert addButtonWithTitle:@"Continue"].hasDestructiveAction = YES;
        return [alert runModal] == NSAlertSecondButtonReturn;
    }
}


// A single guardian PIN belongs to the signed-in Mac user, never to an
// exported preferences file. The Blood UI only receives a yes/no result.
static NSData *guardianEntry(NSString *title, BOOL creating) {
    NSAlert *dialog = [NSAlert new];
    dialog.messageText = title;
    dialog.informativeText = creating
        ? @"Choose 6 to 12 digits. All protected profiles on this Mac use this PIN."
        : @"Enter the guardian PIN for this Mac.";
    NSSecureTextField *first = [[NSSecureTextField alloc] initWithFrame:NSMakeRect(0, creating ? 34 : 0, 290, 26)];
    first.placeholderString = @"Guardian PIN";
    first.accessibilityLabel = first.placeholderString;
    NSSecureTextField *second = [[NSSecureTextField alloc] initWithFrame:NSMakeRect(0, 0, 290, 26)];
    second.placeholderString = @"Confirm PIN";
    second.accessibilityLabel = second.placeholderString;
    NSView *fields = [[NSView alloc] initWithFrame:NSMakeRect(0, 0, 290, creating ? 60 : 26)];
    [fields addSubview:first];
    if (creating) {
        [fields addSubview:second];
        first.nextKeyView = second;
    }
    dialog.accessoryView = fields;
    [dialog addButtonWithTitle:creating ? @"Save PIN" : @"Continue"];
    [dialog addButtonWithTitle:@"Cancel"];
    dialog.window.initialFirstResponder = first;
    BOOL submitted = NSApp.isActive && [dialog runModal] == NSAlertFirstButtonReturn;
    BOOL valid = submitted && first.stringValue.length >= 6 && first.stringValue.length <= 12 &&
        [first.stringValue rangeOfCharacterFromSet:[NSCharacterSet characterSetWithCharactersInString:@"0123456789"].invertedSet].location == NSNotFound &&
        (!creating || [first.stringValue isEqualToString:second.stringValue]);
    NSData *data = valid ? [first.stringValue dataUsingEncoding:NSASCIIStringEncoding] : nil;
    first.stringValue = @"";
    second.stringValue = @"";
    if (submitted && !valid && NSApp.isActive) {
        NSAlert *issue = [NSAlert new];
        issue.messageText = creating ? @"Enter the same 6 to 12 digits twice." : @"Enter 6 to 12 digits.";
        [issue runModal];
    }
    return data;
}

// Recovery never opens a profile. The new PIN is still required to unlock.
static BOOL authenticateGuardianOwner(void) {
    LAContext *context = [LAContext new];
    if (![context canEvaluatePolicy:LAPolicyDeviceOwnerAuthentication error:NULL]) return NO;
    dispatch_semaphore_t done = dispatch_semaphore_create(0);
    __block BOOL verified = NO;
    [context evaluatePolicy:LAPolicyDeviceOwnerAuthentication
            localizedReason:@"Reset the LoomTV guardian PIN for this Mac"
                      reply:^(BOOL success, NSError *error) {
        verified = success && error == nil;
        dispatch_semaphore_signal(done);
    }];
    if (dispatch_semaphore_wait(done, dispatch_time(DISPATCH_TIME_NOW, 90 * NSEC_PER_SEC))) {
        [context invalidate];
        return NO;
    }
    return verified;
}

// 0 verify, 1 enroll or verify, 2 change, 3 host capability, 4 recover, 5 recovery support.
uint64_t loom_settings_pin(uint64_t mode) {
    @autoreleasepool {
        if (mode == 3 || mode == 5) return 1;
        if (mode > 4 || !LoomCanPresentForm()) return 0;
        if (mode == 4 && !authenticateGuardianOwner()) return 0;
        static NSUInteger failures;
        static NSTimeInterval retryAfter;
        if (mode != 4 && NSProcessInfo.processInfo.systemUptime < retryAfter) {
            NSAlert *alert = [NSAlert new];
            alert.messageText = @"Wait 30 seconds before trying the PIN again.";
            [alert runModal];
            return 0;
        }
        NSDictionary *key = @{
            (__bridge id)kSecClass: (__bridge id)kSecClassGenericPassword,
            (__bridge id)kSecAttrService: @"org.loomtv.blood.guardian",
            (__bridge id)kSecAttrAccount: @"local-guardian"
        };
        NSMutableDictionary *query = [key mutableCopy];
        query[(__bridge id)kSecReturnData] = @YES;
        query[(__bridge id)kSecMatchLimit] = (__bridge id)kSecMatchLimitOne;
        CFTypeRef result = NULL;
        OSStatus status = SecItemCopyMatching((__bridge CFDictionaryRef)query, &result);
        NSData *saved = CFBridgingRelease(result);
        if (mode == 4) {
            failures = 0;
            retryAfter = 0;
        }
        if (status == errSecItemNotFound && (mode == 1 || mode == 4)) {
            NSData *created = guardianEntry(@"Set a guardian PIN", YES);
            if (!created) return 0;
            NSMutableDictionary *entry = [key mutableCopy];
            entry[(__bridge id)kSecValueData] = created;
            entry[(__bridge id)kSecAttrLabel] = @"LoomTV guardian PIN";
            return SecItemAdd((__bridge CFDictionaryRef)entry, NULL) == errSecSuccess;
        }
        if (status != errSecSuccess || ![saved isKindOfClass:NSData.class]) return 0;
        if (mode != 4) {
            NSData *entered = guardianEntry(@"Guardian PIN", NO);
            if (!entered) return 0;
            if (![saved isEqualToData:entered]) {
                if (++failures >= 5) {
                    retryAfter = NSProcessInfo.processInfo.systemUptime + 30;
                    failures = 0;
                }
                return 0;
            }
            failures = 0;
            if (mode != 2) return 1;
        }
        NSData *replacement = guardianEntry(@"Change guardian PIN", YES);
        if (!replacement) return 0;
        NSDictionary *update = @{(__bridge id)kSecValueData: replacement};
        return SecItemUpdate((__bridge CFDictionaryRef)key, (__bridge CFDictionaryRef)update) == errSecSuccess;
    }
}

#import "provider_key.h"

// 0 checks presence without retrieving the secret, 1 edits, 2 removes.
uint64_t loom_settings_key(uint64_t mode, const uint8_t *bytes, size_t length) {
    @autoreleasepool {
        NSString *provider = [[NSString alloc] initWithBytes:bytes length:length encoding:NSUTF8StringEncoding];
        NSDictionary *query = LoomKeyQuery(provider);
        if (!query || mode > 2) return 0;
        if (LoomFileKey(provider)) return 4;
        if (mode == 0) return SecItemCopyMatching((__bridge CFDictionaryRef)query, NULL) == errSecSuccess;
        if (!LoomCanPresentForm()) return 0;
        if (mode == 2) {
            OSStatus status = SecItemDelete((__bridge CFDictionaryRef)query);
            return status == errSecSuccess || status == errSecItemNotFound ? 1 : 2;
        }
        NSString *name = @{@"tmdb":@"TMDB", @"omdb":@"OMDb", @"tvdb":@"TheTVDB", @"fanart":@"Fanart.tv", @"mdblist":@"MDBList"}[provider];
        NSAlert *alert = [NSAlert new];
        alert.messageText = [name stringByAppendingString:@" API key"];
        alert.informativeText = @"The key is saved in your Mac’s Keychain. Replacing a key affects all adult Blood profiles.";
        NSSecureTextField *field = [[NSSecureTextField alloc] initWithFrame:NSMakeRect(0,0,350,28)];
        field.placeholderString = [provider isEqual:@"tmdb"] ? @"API key or read token" : @"API key";
        [field setAccessibilityLabel:alert.messageText];
        alert.accessoryView = field;
        [alert addButtonWithTitle:@"Save"];
        [alert addButtonWithTitle:@"Cancel"].keyEquivalent = @"\e";
        alert.window.initialFirstResponder = field;
        if ([alert runModal] != NSAlertFirstButtonReturn) return 0;
        NSString *key = [field.stringValue stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet];
        field.stringValue = @"";
        NSCharacterSet *allowed = [NSCharacterSet characterSetWithCharactersInString:@"abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789._-"];
        if (!key.length || key.length > 2048 || [key rangeOfCharacterFromSet:allowed.invertedSet].location != NSNotFound) return 3;
        NSDictionary *attributes = @{(__bridge id)kSecValueData: [key dataUsingEncoding:NSUTF8StringEncoding]};
        OSStatus status = SecItemUpdate((__bridge CFDictionaryRef)query, (__bridge CFDictionaryRef)attributes);
        if (status == errSecItemNotFound) {
            NSMutableDictionary *entry = [query mutableCopy];
            [entry addEntriesFromDictionary:attributes];
            entry[(__bridge id)kSecAttrLabel] = [@"LoomTV Blood " stringByAppendingString:name];
            status = SecItemAdd((__bridge CFDictionaryRef)entry, NULL);
        }
        return status == errSecSuccess ? 1 : 2;
    }
}
