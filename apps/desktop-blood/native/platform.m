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
        if (mode >= sizeof(loom_art_sizes)/sizeof(loom_art_sizes[0])) return 0;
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
            CGFloat scale = MAX(width / w, height / h);
            CGContextSetRGBFillColor(ctx, 0.08, 0.09, 0.11, 1);
            CGContextFillRect(ctx, CGRectMake(0, 0, width, height));
            CGContextDrawImage(ctx, CGRectMake((width - w * scale) / 2, (height - h * scale) / 2,
                                              w * scale, h * scale), image);
        }
        CGContextRelease(ctx);
        CGImageRelease(image);
        if (mode == 5) straightAlpha(out, capacity);
        if (mode == 2 || mode == 4) loom_shade_backdrop(out, mode == 4);
        return 1;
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
        NSMutableDictionary *style = [@{NSFontAttributeName:font, NSKernAttributeName:@(-5.4),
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
        NSPoint origin = NSMakePoint(3, (144 - size.height) / 2 - 12);
        // A single soft drop shadow follows the glyphs at the texture's 2x scale.
        NSShadow *shadow = [NSShadow new];
        shadow.shadowColor = [NSColor colorWithWhite:0 alpha:0.80];
        shadow.shadowOffset = NSMakeSize(0, -6);
        shadow.shadowBlurRadius = 8;
        style[NSShadowAttributeName] = shadow;
        style[NSForegroundColorAttributeName] = [NSColor colorWithWhite:0 alpha:0.6];
        style[NSStrokeWidthAttributeName] = @3.33;
        style[NSStrokeColorAttributeName] = [NSColor colorWithSRGBRed:0 green:0.09 blue:0.18 alpha:0.95];
        [text drawAtPoint:origin withAttributes:style];
        [style removeObjectForKey:NSShadowAttributeName];
        [style removeObjectForKey:NSStrokeWidthAttributeName];
        style[NSForegroundColorAttributeName] = accent;
        [text drawAtPoint:origin withAttributes:style];
        [NSGraphicsContext restoreGraphicsState];
        CGContextRelease(ctx);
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
