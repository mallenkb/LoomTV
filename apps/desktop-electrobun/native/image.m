#import <AppKit/AppKit.h>
#import <ImageIO/ImageIO.h>

// Decode input with ImageIO only after checking the dimensions from its header.
void *loomImageCreate(const void *bytes, size_t length) {
    @autoreleasepool {
        if (!bytes || !length || length > 32 * 1024 * 1024) return NULL;
        NSData *data = [NSData dataWithBytes:bytes length:length];
        CGImageSourceRef source = CGImageSourceCreateWithData((__bridge CFDataRef)data, NULL);
        if (!source) return NULL;
        NSDictionary *properties = CFBridgingRelease(CGImageSourceCopyPropertiesAtIndex(source, 0, NULL));
        uint64_t w = [properties[(__bridge NSString *)kCGImagePropertyPixelWidth] unsignedLongLongValue];
        uint64_t h = [properties[(__bridge NSString *)kCGImagePropertyPixelHeight] unsignedLongLongValue];
        CGImageRef image = NULL;
        if (w && h && w <= 16384 && h <= 16384 && w*h <= 40000000)
            image = CGImageSourceCreateImageAtIndex(source, 0, NULL);
        CFRelease(source);
        return (void *)image;
    }
}
size_t loomImageWidth(void *image) { return CGImageGetWidth(image); }
size_t loomImageHeight(void *image) { return CGImageGetHeight(image); }
void *loomImageCrop(void *image, int x, int y, int w, int h) { return (void *)CGImageCreateWithImageInRect(image, CGRectMake(x,y,w,h)); }
void *loomImageResize(void *image, int w, int h) {
    if (!w || !h || w > 16384 || h > 16384 || (uint64_t)w*h>40000000) return NULL;
    CGColorSpaceRef colors = CGColorSpaceCreateDeviceRGB();
    CGContextRef context = CGBitmapContextCreate(NULL,w,h,8,0,colors,(CGBitmapInfo)kCGImageAlphaPremultipliedLast);
    CGColorSpaceRelease(colors);
    if (!context) return NULL;
    CGContextSetInterpolationQuality(context,kCGInterpolationHigh);
    CGContextDrawImage(context,CGRectMake(0,0,w,h),image);
    CGImageRef result = CGBitmapContextCreateImage(context);
    CGContextRelease(context);
    return (void *)result;
}
void loomImageRelease(void *image) { if (image) CGImageRelease(image); }
void *loomImageEncode(void *image, int jpeg, int quality) {
    @autoreleasepool {
        NSBitmapImageRep *rep = [[NSBitmapImageRep alloc] initWithCGImage:image];
        NSData *data = [rep representationUsingType:jpeg ? NSBitmapImageFileTypeJPEG : NSBitmapImageFileTypePNG
            properties:@{NSImageCompressionFactor: @(MAX(0,MIN(100,quality))/100.0)}];
        return (__bridge_retained void *)data;
    }
}
size_t loomDataSize(void *data) { return [(__bridge NSData *)data length]; }
const void *loomDataBytes(void *data) { return [(__bridge NSData *)data bytes]; }
void loomDataRelease(void *data) { if (data) CFRelease(data); }

