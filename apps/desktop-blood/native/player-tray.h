// The video and the transparent Metal controls live in different layers.
// Blur only the incoming, full-height tray in the controls layer. Using a
// green-channel mask keeps the rest of the overlay (and the movie) sharp.
#import <CoreImage/CoreImage.h>
#import <QuartzCore/QuartzCore.h>

static CIFilter *loomTrayFilter(CGSize pixels, CGFloat width, CGFloat radius) {
    if (width <= 0 || radius <= 0 || pixels.width <= 0 || pixels.height <= 0) return nil;
    CGRect extent = (CGRect){CGPointZero, pixels};
    CGRect tray = CGRectMake(MAX(0, pixels.width-width), 0, MIN(width, pixels.width), pixels.height);
    CIImage *base = [[CIImage imageWithColor:CIColor.blackColor] imageByCroppingToRect:extent];
    CIImage *strip = [[CIImage imageWithColor:CIColor.whiteColor] imageByCroppingToRect:tray];
    CIFilter *filter = [CIFilter filterWithName:@"CIMaskedVariableBlur"];
    [filter setValue:[strip imageByCompositingOverImage:base] forKey:@"inputMask"];
    [filter setValue:@(radius) forKey:kCIInputRadiusKey];
    return filter;
}

static void loomSetTrayBlur(CALayer *layer, CGFloat width, CGFloat radius) {
    static __weak CALayer *previous;
    static CIFilter *installed;
    CALayer *old = previous;
    if (!old && !layer) return;
    [CATransaction begin];
    [CATransaction setDisableActions:YES];
    if (old && installed && [old.filters containsObject:installed]) {
        NSMutableArray *rest = old.filters.mutableCopy;
        [rest removeObjectIdenticalTo:installed];
        old.filters = rest.count ? rest : nil;
    }
    previous = nil;
    installed = nil;
    if (layer && radius > 0) {
        CGFloat scale = layer.contentsScale;
        CGSize size = layer.bounds.size;
        CIFilter *blur = loomTrayFilter(CGSizeMake(size.width*scale, size.height*scale), width*scale, radius*scale);
        if (blur) {
            layer.filters = [(layer.filters ?: @[]) arrayByAddingObject:blur];
            installed = layer.filters.lastObject;
            previous = layer;
        }
    }
    [CATransaction commit];
}
