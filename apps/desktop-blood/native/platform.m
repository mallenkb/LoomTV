#import <AppKit/AppKit.h>
#import <ImageIO/ImageIO.h>
#import <UniformTypeIdentifiers/UniformTypeIdentifiers.h>

uint64_t loom_choose_path(uint64_t mode, uint8_t *output, size_t size) {
    @autoreleasepool {
        NSOpenPanel *picker = [NSOpenPanel openPanel];
        BOOL folder = mode == 1;
        picker.canChooseDirectories = folder;
        picker.canChooseFiles = !folder;
        picker.allowsMultipleSelection = NO;
        picker.prompt = folder ? @"Add Folder" : @"Play";
        if (mode == 2) {
            picker.prompt = @"Add Subtitles";
            NSMutableArray *types = [NSMutableArray array];
            for (NSString *ext in @[@"srt", @"ass", @"ssa", @"vtt", @"sub", @"idx"]) {
                UTType *type = [UTType typeWithFilenameExtension:ext];
                if (type) [types addObject:type];
            }
            picker.allowedContentTypes = types;
        } else if (!folder) {
            NSMutableArray *types = [NSMutableArray arrayWithObject:UTTypeMovie];
            for (NSString *ext in @[@"mkv", @"webm", @"avi", @"ts", @"m2ts", @"flv", @"wmv", @"ogv", @"m4v", @"mpg"]) {
                UTType *type = [UTType typeWithFilenameExtension:ext];
                if (type) [types addObject:type];
            }
            picker.allowedContentTypes = types;
        }
        if ([picker runModal] != NSModalResponseOK || !picker.URL.fileURL) return 0;
        NSData *path = [picker.URL.path dataUsingEncoding:NSUTF8StringEncoding];
        if (!path.length || path.length > size) return 0;
        memcpy(output, path.bytes, path.length);
        return path.length;
    }
}

// Decode a bounded thumbnail, preserving aspect ratio and cropping to a 2:3 card.
// Blood owns the destination bytes and the window's GPU image handles.
uint64_t loom_poster(const uint8_t *path, size_t length, uint8_t *out, size_t capacity) {
    @autoreleasepool {
        const size_t width = 320, height = 480;
        if (!length || capacity != width * height * 4) return 0;
        NSString *file = [[NSString alloc] initWithBytes:path length:length encoding:NSUTF8StringEncoding];
        if (!file.absolutePath) return 0;
        NSURL *url = [NSURL fileURLWithPath:file];
        CGImageSourceRef source = CGImageSourceCreateWithURL((__bridge CFURLRef)url, NULL);
        if (!source) return 0;
        NSDictionary *options = @{
            (__bridge NSString *)kCGImageSourceCreateThumbnailFromImageAlways: @YES,
            (__bridge NSString *)kCGImageSourceCreateThumbnailWithTransform: @YES,
            (__bridge NSString *)kCGImageSourceThumbnailMaxPixelSize: @(height * 2)
        };
        CGImageRef image = CGImageSourceCreateThumbnailAtIndex(source, 0, (__bridge CFDictionaryRef)options);
        CFRelease(source);
        if (!image) return 0;
        CGColorSpaceRef rgb = CGColorSpaceCreateWithName(kCGColorSpaceSRGB);
        CGContextRef ctx = CGBitmapContextCreate(out, width, height, 8, width * 4, rgb,
            kCGImageAlphaPremultipliedLast | kCGBitmapByteOrder32Big);
        CGColorSpaceRelease(rgb);
        if (!ctx) { CGImageRelease(image); return 0; }
        CGFloat w = CGImageGetWidth(image), h = CGImageGetHeight(image);
        CGFloat scale = MAX(width / w, height / h);
        CGContextSetRGBFillColor(ctx, 0.08, 0.09, 0.11, 1);
        CGContextFillRect(ctx, CGRectMake(0, 0, width, height));
        CGContextDrawImage(ctx, CGRectMake((width - w * scale) / 2, (height - h * scale) / 2,
                                          w * scale, h * scale), image);
        CGContextRelease(ctx);
        CGImageRelease(image);
        return 1;
    }
}
