// Render one local PDF page without creating an application or a window.
#import <Foundation/Foundation.h>
#import <CoreGraphics/CoreGraphics.h>
#import <ImageIO/ImageIO.h>
#import <math.h>

int main(int argc, const char **argv) {
    @autoreleasepool {
        if (argc != 4) return 2;
        NSURL *url = [NSURL fileURLWithPath:[NSString stringWithUTF8String:argv[2]]];
        CGPDFDocumentRef doc = CGPDFDocumentCreateWithURL((__bridge CFURLRef)url);
        if (!doc || !CGPDFDocumentIsUnlocked(doc)) return 1;
        size_t count = CGPDFDocumentGetNumberOfPages(doc);
        if (count == 0 || count > 50000) return 1;
        if (strcmp(argv[1], "describe") == 0) {
            printf("{\"count\":%zu}", count);
            CGPDFDocumentRelease(doc);
            return 0;
        }
        char *end = NULL;
        long index = strtol(argv[3], &end, 10);
        if (strcmp(argv[1], "part") != 0 || !end || *end || index < 0 || (size_t)index >= count) return 2;
        CGPDFPageRef page = CGPDFDocumentGetPage(doc, index + 1);
        if (!page) return 1;
        CGRect box = CGPDFPageGetBoxRect(page, kCGPDFCropBox);
        CGFloat w = box.size.width, h = box.size.height;
        if (!isfinite(w) || !isfinite(h) || w <= 0 || h <= 0) return 1;
        if (abs(CGPDFPageGetRotationAngle(page)) % 180 == 90) { CGFloat swap = w; w = h; h = swap; }
        CGFloat scale = 1800 / MAX(w, h);
        size_t width = MAX(1, lround(w * scale)), height = MAX(1, lround(h * scale));
        CGColorSpaceRef color = CGColorSpaceCreateWithName(kCGColorSpaceSRGB);
        CGContextRef ctx = CGBitmapContextCreate(NULL, width, height, 8, width * 4, color, (CGBitmapInfo)kCGImageAlphaNoneSkipLast);
        CGColorSpaceRelease(color);
        if (!ctx) return 1;
        CGRect bounds = CGRectMake(0, 0, width, height);
        CGContextSetRGBFillColor(ctx, 1, 1, 1, 1);
        CGContextFillRect(ctx, bounds);
        CGContextConcatCTM(ctx, CGPDFPageGetDrawingTransform(page, kCGPDFCropBox, bounds, 0, true));
        CGContextDrawPDFPage(ctx, page);
        CGImageRef image = CGBitmapContextCreateImage(ctx);
        NSMutableData *data = [NSMutableData data];
        CGImageDestinationRef png = CGImageDestinationCreateWithData((__bridge CFMutableDataRef)data, CFSTR("public.png"), 1, NULL);
        if (!image || !png) return 1;
        CGImageDestinationAddImage(png, image, NULL);
        bool written = CGImageDestinationFinalize(png) && fwrite(data.bytes, 1, data.length, stdout) == data.length;
        CFRelease(png); CGImageRelease(image); CGContextRelease(ctx); CGPDFDocumentRelease(doc);
        return written ? 0 : 1;
    }
}
