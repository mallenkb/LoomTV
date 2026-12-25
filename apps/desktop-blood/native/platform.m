#import "form_input.h"
#import <ImageIO/ImageIO.h>
#import <UniformTypeIdentifiers/UniformTypeIdentifiers.h>

// Blood's window does not install the AppKit Edit menu. Route its standard
// shortcuts to the active form's field editor without a process-wide monitor.
BOOL LoomHandleEditCommand(NSTextView *editor, NSEvent *event) {
    if (!editor || event.type != NSEventTypeKeyDown || !LoomCanPresentForm() ||
        event.window != editor.window || !editor.window.isKeyWindow ||
        editor.window.firstResponder != editor || editor.hasMarkedText) return NO;
    NSEventModifierFlags flags = event.modifierFlags & (NSEventModifierFlagCommand |
        NSEventModifierFlagOption | NSEventModifierFlagControl | NSEventModifierFlagShift);
    BOOL redo = flags == (NSEventModifierFlagCommand | NSEventModifierFlagShift);
    if (flags != NSEventModifierFlagCommand && !redo) return NO;
    NSString *key = event.charactersIgnoringModifiers.lowercaseString;
    if ([key isEqual:@"z"]) {
        if (redo) [editor.undoManager redo]; else [editor.undoManager undo];
    } else if (redo) return NO;
    else if ([key isEqual:@"a"]) [editor selectAll:nil];
    else if ([key isEqual:@"c"]) [editor copy:nil];
    else if ([key isEqual:@"x"]) [editor cut:nil];
    else if ([key isEqual:@"v"]) [editor pasteAsPlainText:nil];
    else return NO;
    return YES;
}

void LoomConfigureEditor(NSTextView *editor) {
    editor.allowsUndo = YES;
    editor.automaticTextCompletionEnabled = NO;
    editor.automaticSpellingCorrectionEnabled = NO;
    editor.automaticTextReplacementEnabled = NO;
    editor.automaticQuoteSubstitutionEnabled = NO;
    editor.automaticDashSubstitutionEnabled = NO;
    editor.continuousSpellCheckingEnabled = NO;
}

@implementation LoomFormField
- (instancetype)initWithFrame:(NSRect)frame {
    self = [super initWithFrame:frame];
    if (self) {
        self.usesSingleLineMode = YES;
        self.cell.scrollable = YES;
    }
    return self;
}
- (void)textDidBeginEditing:(NSNotification *)notification {
    [super textDidBeginEditing:notification];
    if ([self.currentEditor isKindOfClass:NSTextView.class]) {
        LoomConfigureEditor((NSTextView *)self.currentEditor);
    }
}
- (BOOL)performKeyEquivalent:(NSEvent *)event {
    if ([self.currentEditor isKindOfClass:NSTextView.class] &&
        LoomHandleEditCommand((NSTextView *)self.currentEditor, event)) return YES;
    return [super performKeyEquivalent:event];
}
@end

uint64_t loom_choose_path(uint64_t mode, uint8_t *output, size_t size) {
    @autoreleasepool {
        if (!LoomCanPresentForm()) return 0;
        NSOpenPanel *picker = [NSOpenPanel openPanel];
        BOOL folder = mode == 1;
        picker.canChooseDirectories = folder;
        picker.canChooseFiles = !folder;
        picker.allowsMultipleSelection = NO;
        picker.prompt = folder ? @"Add Folder" : @"Play";
        if (mode == 3) {
            picker.prompt = @"Choose Image";
            picker.allowedContentTypes = @[UTTypeImage];
        } else if (mode == 2) {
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

#include "artwork.h"

// Core Graphics draws premultiplied pixels. Blood uploads straight RGBA.
static void straightAlpha(uint8_t *out, size_t bytes) {
    for (size_t i = 0; i < bytes; i += 4) {
        unsigned alpha = out[i+3];
        if (alpha && alpha < 255)
            for (size_t c = 0; c < 3; ++c) out[i+c] = (out[i+c] * 255u + alpha/2) / alpha;
    }
}

// Decode only the pixels required by the card, rail or hero.
// Blood owns the destination bytes and the window's GPU image handles.
uint64_t loom_artwork(uint64_t mode, const uint8_t *path, size_t length, uint8_t *out, size_t capacity) {
    @autoreleasepool {
        uint64_t ratio, viewport;
        if (!loom_art_request(mode, &mode, &ratio, &viewport)) return 0;
        const size_t width = loom_art_sizes[mode].width, height = loom_art_sizes[mode].height;
        if (!length || capacity != width * height * 4) return 0;
        NSString *file = [[NSString alloc] initWithBytes:path length:length encoding:NSUTF8StringEncoding];
        if (!file.absolutePath) return 0;
        NSURL *url = [NSURL fileURLWithPath:file];
        CGImageSourceRef source = CGImageSourceCreateWithURL((__bridge CFURLRef)url, NULL);
        if (!source) return 0;
        NSDictionary *options = @{
            (__bridge NSString *)kCGImageSourceCreateThumbnailFromImageAlways: @YES,
            (__bridge NSString *)kCGImageSourceCreateThumbnailWithTransform: @YES,
            (__bridge NSString *)kCGImageSourceThumbnailMaxPixelSize: @(MAX(width, height) * 2)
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
        if (mode == 5) {
            CGFloat scale = MIN(width / w, height / h);
            CGContextClearRect(ctx, CGRectMake(0, 0, width, height));
            CGContextDrawImage(ctx, CGRectMake(0, 0, w * scale, h * scale), image);
        } else {
            // Crop the original image against the actual viewport before
            // fitting it into the fixed-size texture used by the vignette.
            CGFloat target = ratio ? ratio / 1000.0 : (CGFloat)width / height;
            CGFloat source = w / h;
            CGFloat drawWidth = width * MAX(1.0, source / target);
            CGFloat drawHeight = height * MAX(1.0, target / source);
            CGContextSetRGBFillColor(ctx, 0.08, 0.09, 0.11, 1);
            CGContextFillRect(ctx, CGRectMake(0, 0, width, height));
            CGContextDrawImage(ctx, CGRectMake((width - drawWidth) / 2, (height - drawHeight) / 2,
                                              drawWidth, drawHeight), image);
        }
        CGContextRelease(ctx);
        CGImageRelease(image);
        if (mode == 5) straightAlpha(out, capacity);
        if (mode == 2 || mode == 4) loom_shade_backdrop(out, mode == 4, ratio, viewport);
        return 1;
    }
}

// The cached title is drawn at 36–60 pt from a 120 pt texture. Smooth
// the premultiplied edges before downsampling to prevent jagged diagonals.
static void smoothTitleLine(uint8_t *line, size_t count, size_t stride) {
    unsigned previous = line[0];
    for (size_t i = 1; i + 1 < count; i++) {
        line += stride;
        unsigned center = *line;
        *line = (previous + 2 * center + line[stride] + 2) / 4;
        previous = center;
    }
}

static void filterHeading(uint8_t *rgba, size_t width, size_t height) {
    // Two separable 1:2:1 passes produce a one-texel standard deviation.
    size_t row = width * 4;
    for (int pass = 0; pass < 2; pass++) {
        for (size_t y = 0; y < height; y++) {
            for (size_t c = 0; c < 4; c++) smoothTitleLine(rgba + y * row + c, width, 4);
        }
        for (size_t x = 0; x < row; x++) smoothTitleLine(rgba + x, height, row);
    }
}

// Rasterize the Modern title with the system font at twice its largest size.
// Blood selects the title, owns the texture and falls back to wrapping long text.
uint64_t loom_heading(uint64_t rgb, const uint8_t *bytes, size_t length, uint8_t *out, size_t capacity) {
    @autoreleasepool {
        if (!length || length > 512 || capacity != 2048 * 144 * 4) return 0;
        NSString *text = [[NSString alloc] initWithBytes:bytes length:length encoding:NSUTF8StringEncoding];
        if (!text.length || [text rangeOfCharacterFromSet:NSCharacterSet.newlineCharacterSet].location != NSNotFound) return 0;
        NSColor *accent = [NSColor colorWithSRGBRed:((rgb >> 16) & 255) / 255.0
                                              green:((rgb >> 8) & 255) / 255.0 blue:(rgb & 255) / 255.0 alpha:1];
        NSFont *font = [NSFont systemFontOfSize:120 weight:NSFontWeightRegular];
        NSMutableDictionary *style = [@{NSFontAttributeName:font, NSKernAttributeName:@(-4.8),
                                       NSForegroundColorAttributeName:accent} mutableCopy];
        NSSize size = [text sizeWithAttributes:style];
        size_t width = (size_t)ceil(size.width) + 32;
        if (width > 2048 || size.height > 150) return 0;
        CGColorSpaceRef space = CGColorSpaceCreateWithName(kCGColorSpaceSRGB);
        CGContextRef ctx = CGBitmapContextCreate(out, width, 144, 8, width * 4, space,
            kCGImageAlphaPremultipliedLast | kCGBitmapByteOrder32Big);
        CGColorSpaceRelease(space);
        if (!ctx) return 0;
        [NSGraphicsContext saveGraphicsState];
        NSGraphicsContext.currentContext = [NSGraphicsContext graphicsContextWithCGContext:ctx flipped:NO];
        CGContextConcatCTM(ctx, CGAffineTransformMake(1, 0, 0.122785, 1, 0, 0));
        // Keep the stroke and descenders inside the bitmap. The Blood
        // layout offsets the leading gutter to align the ink with the copy.
        NSRect ink = [text boundingRectWithSize:NSMakeSize(2048, 144)
                                        options:NSStringDrawingUsesDeviceMetrics attributes:style];
        CGFloat baseline = size.height - font.ascender;
        CGFloat y = MAX((144 - size.height) / 2 - 14, 3 - NSMinY(ink) - baseline);
        NSPoint origin = NSMakePoint(MAX(0.6, 2 - NSMinX(ink)), y + 1.5);
        // Two offset shadows and the dark blue stroke sit behind the fill.
        NSShadow *shadow = [NSShadow new];
        shadow.shadowColor = [NSColor colorWithWhite:0 alpha:0.42];
        shadow.shadowOffset = NSMakeSize(0, -8);
        shadow.shadowBlurRadius = 2;
        style[NSShadowAttributeName] = shadow;
        style[NSForegroundColorAttributeName] = [NSColor colorWithWhite:0 alpha:0.6];
        style[NSStrokeWidthAttributeName] = @4.1;
        style[NSStrokeColorAttributeName] = [NSColor colorWithSRGBRed:0 green:0.09 blue:0.18 alpha:0.95];
        [text drawAtPoint:origin withAttributes:style];
        [style removeObjectForKey:NSStrokeWidthAttributeName];
        shadow.shadowColor = [NSColor colorWithWhite:0 alpha:0.35];
        shadow.shadowOffset = NSMakeSize(6, -8);
        style[NSShadowAttributeName] = shadow;
        style[NSForegroundColorAttributeName] = accent;
        [text drawAtPoint:origin withAttributes:style];
        [NSGraphicsContext restoreGraphicsState];
        CGContextRelease(ctx);
        filterHeading(out, width, 144);
        straightAlpha(out, width * 144 * 4);
        return width;
    }
}

uint64_t loom_monotonic_ms(void) {
    return (uint64_t)(NSProcessInfo.processInfo.systemUptime * 1000);
}

uint64_t loom_settings_reduced_motion(void) {
    @autoreleasepool { return NSWorkspace.sharedWorkspace.accessibilityDisplayShouldReduceMotion; }
}

// The carousel's clock stops during interaction and while the window is hidden.
uint64_t loom_hero_time(void) {
    @autoreleasepool {
        NSWindow *window = NSApp.keyWindow;
        if (!window || !(window.occlusionState & NSWindowOcclusionStateVisible)) return 0;
        NSView *view = window.contentView;
        NSPoint p = [view convertPoint:window.mouseLocationOutsideOfEventStream fromView:nil];
        CGFloat y = view.isFlipped ? p.y : NSHeight(view.bounds) - p.y;
        CGFloat hero = MAX(608, MIN(691.2, NSHeight(view.bounds) * .76));
        if (NSPointInRect(p, view.bounds) && p.x >= 80 && y < hero) return 0;
        if (NSApp.currentEvent.type == NSEventTypeKeyDown) return 0;
        return loom_monotonic_ms();
    }
}

// AppKit owns a single nonmodal color panel. Only claim it in response to
// a swatch click in this app. Keep the movie and Blood's event loop running.
@interface LoomSubtitleColor : NSObject
@property(nonatomic) uint64_t field;
@property(nonatomic) uint64_t pending;
@property(nonatomic) BOOL previousAlpha;
@property(nonatomic) BOOL previousContinuous;
@property(nonatomic, strong) NSColorPanel *panel;
@end

@implementation LoomSubtitleColor
- (void)changed:(NSColorPanel *)sender {
    NSColor *c = [sender.color colorUsingColorSpace:NSColorSpace.sRGBColorSpace];
    if (!c) return;
    uint64_t red = lround(fmax(0, fmin(1, c.redComponent)) * 255);
    uint64_t green = lround(fmax(0, fmin(1, c.greenComponent)) * 255);
    uint64_t blue = lround(fmax(0, fmin(1, c.blueComponent)) * 255);
    self.pending = 2 + ((red << 16) | (green << 8) | blue);
}
@end

static LoomSubtitleColor *subtitleColor;

void loom_player_subtitle_picker_close(void) {
    if (!subtitleColor || !NSThread.isMainThread) return;
    NSColorPanel *panel = subtitleColor.panel;
    [panel setTarget:nil];
    [panel setAction:NULL];
    panel.showsAlpha = subtitleColor.previousAlpha;
    panel.continuous = subtitleColor.previousContinuous;
    [panel orderOut:nil];
    subtitleColor = nil;
}

// Zero requests the inline fallback. One dismisses the active swatch.
// A committed sRGB sample uses an offset of two so black is unambiguous.
uint64_t loom_player_subtitle_picker(uint64_t field, uint64_t rgb) {
    if (!NSThread.isMainThread || field > 2 || rgb > 0xffffff) return 0;
    if (!field) { loom_player_subtitle_picker_close(); return 1; }
    @autoreleasepool {
        if (!subtitleColor || subtitleColor.field != field) {
            if (!LoomCanPresentForm()) { loom_player_subtitle_picker_close(); return 0; }
            NSColorPanel *panel = NSColorPanel.sharedColorPanel;
            if (!subtitleColor) {
                if (panel.isVisible) return 0;
                subtitleColor = [LoomSubtitleColor new];
                subtitleColor.panel = panel;
                subtitleColor.previousAlpha = panel.showsAlpha;
                subtitleColor.previousContinuous = panel.continuous;
            }
            [panel setTarget:nil];
            [panel setAction:NULL];
            panel.showsAlpha = NO;
            panel.continuous = NO;
            panel.color = [NSColor colorWithSRGBRed:((rgb >> 16) & 255) / 255.0
                                              green:((rgb >> 8) & 255) / 255.0
                                               blue:(rgb & 255) / 255.0 alpha:1.0];
            subtitleColor.field = field;
            subtitleColor.pending = 0;
            [panel setTarget:subtitleColor];
            [panel setAction:@selector(changed:)];
            [panel orderFront:nil];
        }
        if (subtitleColor.pending) {
            uint64_t color = subtitleColor.pending;
            subtitleColor.pending = 0;
            return color;
        }
        if (!subtitleColor.panel.isVisible) {
            loom_player_subtitle_picker_close();
            return 1;
        }
        return UINT64_MAX;
    }
}
