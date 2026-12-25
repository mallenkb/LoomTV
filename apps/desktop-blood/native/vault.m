#import <AppKit/AppKit.h>
#import <ImageIO/ImageIO.h>
#import <Security/Security.h>
#import "provider_key.h"

// Playlist and add-on addresses often hold a password. They live in one Keychain
// item, next to the key that encrypts the stored channel lists. Nothing here logs.
static NSDictionary *vaultItem(void) {
    return @{
        (__bridge id)kSecClass: (__bridge id)kSecClassGenericPassword,
        (__bridge id)kSecAttrService: @"org.loomtv.blood.media",
        (__bridge id)kSecAttrAccount: @"sources"
    };
}

// Tests and hidden runs set LOOMTV_TEST_VAULT, so macOS never asks about the
// Keychain. A private file in their own state folder stands in for the item.
static NSString *testVault(void) {
    if (!LoomTestVault()) return nil;
    return [NSProcessInfo.processInfo.environment[@"XDG_STATE_HOME"]
        stringByAppendingPathComponent:@"loomtv-blood/test-vault.json"];
}

// The byte count, zero when nothing was ever saved, and -1 when the Keychain
// refuses. Blood never writes after -1, so a locked Keychain can't lose addresses.
int64_t loom_media_vault_read(uint8_t *out, size_t capacity) {
    @autoreleasepool {
        NSString *file = testVault();
        if (file) {
            if (![NSFileManager.defaultManager fileExistsAtPath:file]) return 0;
            NSData *saved = [NSData dataWithContentsOfFile:file];
            if (!saved.length || saved.length > capacity) return -1;
            memcpy(out, saved.bytes, saved.length);
            return (int64_t)saved.length;
        }
        NSMutableDictionary *query = [vaultItem() mutableCopy];
        query[(__bridge id)kSecReturnData] = @YES;
        query[(__bridge id)kSecMatchLimit] = (__bridge id)kSecMatchLimitOne;
        CFTypeRef found = NULL;
        OSStatus status = SecItemCopyMatching((__bridge CFDictionaryRef)query, &found);
        NSData *data = CFBridgingRelease(found);
        if (status == errSecItemNotFound) return 0;
        if (status != errSecSuccess || ![data isKindOfClass:NSData.class] || !data.length || data.length > capacity) return -1;
        memcpy(out, data.bytes, data.length);
        return (int64_t)data.length;
    }
}

int32_t loom_media_vault_write(const uint8_t *bytes, size_t count) {
    @autoreleasepool {
        if (!count) return 0;
        NSData *data = [NSData dataWithBytes:bytes length:count];
        NSString *file = testVault();
        if (file) {
            mkdir(file.stringByDeletingLastPathComponent.fileSystemRepresentation, 0700);
            return [NSFileManager.defaultManager createFileAtPath:file contents:data
                attributes:@{NSFilePosixPermissions: @0600}];
        }
        NSDictionary *item = vaultItem();
        OSStatus status = SecItemUpdate((__bridge CFDictionaryRef)item,
                                        (__bridge CFDictionaryRef)@{(__bridge id)kSecValueData: data});
        if (status == errSecItemNotFound) {
            NSMutableDictionary *entry = [item mutableCopy];
            entry[(__bridge id)kSecValueData] = data;
            entry[(__bridge id)kSecAttrLabel] = @"LoomTV live TV and add-on addresses";
            status = SecItemAdd((__bridge CFDictionaryRef)entry, NULL);
        }
        return status == errSecSuccess;
    }
}

uint64_t loom_media_random(uint8_t *out, size_t count) {
    return SecRandomCopyBytes(kSecRandomDefault, count, out) == errSecSuccess;
}

// Draw a cached picture or an SVG icon into a texture. Logos and icons fit inside
// it and keep their transparency. Posters and backdrops fill it and are cropped.
uint64_t loom_media_picture(const uint8_t *source, size_t length, uint64_t width, uint64_t fill, uint8_t *out, size_t capacity) {
    @autoreleasepool {
        if (!length || !width || width > 4096 || capacity % (width * 4)) return 0;
        size_t height = capacity / (width * 4);
        if (!height || height > 4096) return 0;
        NSData *text = [NSData dataWithBytes:source length:length];
        NSImage *vector = nil;
        CGImageRef image = NULL;
        CGFloat w = 0, h = 0;
        if (source[0] == '<') {
            vector = [[NSImage alloc] initWithData:text];
            w = vector.size.width; h = vector.size.height;
        } else {
            NSString *file = [[NSString alloc] initWithData:text encoding:NSUTF8StringEncoding];
            if (!file.absolutePath) return 0;
            CGImageSourceRef input = CGImageSourceCreateWithURL((__bridge CFURLRef)[NSURL fileURLWithPath:file], NULL);
            if (!input) return 0;
            image = CGImageSourceCreateThumbnailAtIndex(input, 0, (__bridge CFDictionaryRef)@{
                (__bridge NSString *)kCGImageSourceCreateThumbnailFromImageAlways: @YES,
                (__bridge NSString *)kCGImageSourceThumbnailMaxPixelSize: @(MAX(width, height) * 3 / 2)
            });
            CFRelease(input);
            if (image) { w = CGImageGetWidth(image); h = CGImageGetHeight(image); }
        }
        if (w <= 0 || h <= 0) { CGImageRelease(image); return 0; }
        memset(out, 0, capacity);
        CGColorSpaceRef rgb = CGColorSpaceCreateWithName(kCGColorSpaceSRGB);
        CGContextRef ctx = CGBitmapContextCreate(out, width, height, 8, width * 4, rgb,
            kCGImageAlphaPremultipliedLast | kCGBitmapByteOrder32Big);
        CGColorSpaceRelease(rgb);
        if (!ctx) { CGImageRelease(image); return 0; }
        CGFloat scale = fill ? MAX(width / w, height / h) : MIN(width / w, height / h);
        CGRect rect = CGRectMake((width - w * scale) / 2, (height - h * scale) / 2, w * scale, h * scale);
        CGContextSetInterpolationQuality(ctx, kCGInterpolationHigh);
        if (vector) {
            NSGraphicsContext *previous = NSGraphicsContext.currentContext;
            NSGraphicsContext.currentContext = [NSGraphicsContext graphicsContextWithCGContext:ctx flipped:NO];
            [vector drawInRect:rect];
            NSGraphicsContext.currentContext = previous;
        } else CGContextDrawImage(ctx, rect, image);
        CGContextRelease(ctx);
        CGImageRelease(image);
        return 1;
    }
}
