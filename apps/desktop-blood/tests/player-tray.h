// Exercise the app's filter and the lifecycle of the Metal overlay without
// creating a window or capturing a display.
static void checkTrayBlur(void) {
    CALayer *layer = [CALayer layer];
    layer.bounds = CGRectMake(0, 0, 128, 48);
    layer.contentsScale = 2;
    CIFilter *base = [CIFilter filterWithName:@"CIColorControls"];
    layer.filters = @[base];
    loomSetTrayBlur(layer, 48, 8);
    require(layer.filters.count == 2, "tray blur installed once");
    loomSetTrayBlur(layer, 48, 4);
    require(layer.filters.count == 2, "tray blur replaced");
    CIFilter *filter = [layer.filters.lastObject copy];
    require([[filter valueForKey:kCIInputRadiusKey] floatValue] == 8, "retina blur radius");
    CGRect extent = CGRectMake(0, 0, 256, 96);
    CIImage *black = [[CIImage imageWithColor:CIColor.blackColor] imageByCroppingToRect:extent];
    CIImage *white = [[CIImage imageWithColor:CIColor.whiteColor] imageByCroppingToRect:CGRectMake(0, 48, 256, 48)];
    [filter setValue:[white imageByCompositingOverImage:black] forKey:kCIInputImageKey];
    CIContext *context = [CIContext contextWithOptions:@{kCIContextWorkingColorSpace:NSNull.null}];
    uint8_t pixels[96][256][4] = {0};
    [context render:filter.outputImage toBitmap:pixels rowBytes:256*4 bounds:extent format:kCIFormatRGBA8 colorSpace:nil];
    require(abs(pixels[47][128][0] - pixels[48][128][0]) > 252, "outside tray stays sharp");
    require(pixels[47][192][0] > 32 && pixels[47][192][0] < 224 && abs(pixels[47][192][0] - pixels[48][192][0]) < 64, "incoming tray defocus");
    loomSetTrayBlur(nil, 0, 0);
    require(layer.filters.count == 1 && [[(CIFilter *)layer.filters.firstObject name] isEqual:@"CIColorControls"], "reset preserves previous filters");
    puts("Tray blur, Retina scale, mask boundary and removal passed.");
}
