#import "form_input.h"
#import <CoreServices/CoreServices.h>
#import <ImageIO/ImageIO.h>
#import <UniformTypeIdentifiers/UniformTypeIdentifiers.h>
#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <sys/stat.h>
#include <unistd.h>

static NSAlert *dialog(NSString *title, NSString *body, NSString *button) {
    NSAlert *a = [[NSAlert alloc] init];
    a.messageText = title;
    a.informativeText = body;
    [a addButtonWithTitle:button];
    return a;
}

static BOOL confirm(NSAlert *a) {
    [a addButtonWithTitle:@"Cancel"];
    return NSApp.isActive && a.runModal == NSAlertFirstButtonReturn;
}

static void explain(NSString *text) {
    if (NSApp.isActive) [dialog(@"LoomTV", text, @"OK") runModal];
}

static NSTextField *input(NSView *form, NSUInteger row, NSString *label, NSString *value) {
    NSTextField *caption = [NSTextField labelWithString:label];
    caption.frame = NSMakeRect(0, row * 32 + 3, 94, 21);
    [form addSubview:caption];
    NSTextField *field = [[LoomFormField alloc] initWithFrame:NSMakeRect(98, row * 32, 320, 25)];
    field.stringValue = value ?: @"";
    field.accessibilityLabel = label;
    [form addSubview:field];
    return field;
}

static NSString *clean(NSTextField *field) {
    return [field.stringValue stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet];
}

@interface LoomDescriptionEditor : NSTextView
@end

@implementation LoomDescriptionEditor
- (void)insertTab:(id)sender { [self.window selectNextKeyView:self]; }
- (void)insertBacktab:(id)sender { [self.window selectPreviousKeyView:self]; }
- (BOOL)performKeyEquivalent:(NSEvent *)event {
    return LoomHandleEditCommand(self, event) || [super performKeyEquivalent:event];
}
@end

static NSTextView *descriptionInput(NSView *form, NSString *value) {
    NSTextField *label = [NSTextField labelWithString:@"Description"];
    label.frame = NSMakeRect(0, 99, 94, 21);
    [form addSubview:label];
    NSScrollView *scroll = [[NSScrollView alloc] initWithFrame:NSMakeRect(98, 32, 320, 90)];
    scroll.hasVerticalScroller = YES;
    scroll.autohidesScrollers = YES;
    scroll.borderType = NSBezelBorder;
    NSTextView *editor = [[LoomDescriptionEditor alloc] initWithFrame:(NSRect){NSZeroPoint, scroll.contentSize}];
    editor.richText = NO;
    editor.importsGraphics = NO;
    editor.font = [NSFont systemFontOfSize:NSFont.systemFontSize];
    editor.minSize = NSMakeSize(0, scroll.contentSize.height);
    editor.maxSize = NSMakeSize(CGFLOAT_MAX, CGFLOAT_MAX);
    editor.verticallyResizable = YES;
    editor.horizontallyResizable = NO;
    editor.autoresizingMask = NSViewWidthSizable;
    editor.textContainer.widthTracksTextView = YES;
    editor.textContainerInset = NSMakeSize(2, 4);
    editor.accessibilityLabel = label.stringValue;
    LoomConfigureEditor(editor);
    editor.string = value ?: @"";
    scroll.documentView = editor;
    [form addSubview:scroll];
    return editor;
}

static BOOL editDetails(NSMutableDictionary *item) {
    NSAlert *a = dialog(@"Edit details", @"Changes stay in LoomTV on this Mac. The video file stays unchanged.", @"Save");
    NSView *form = [[NSView alloc] initWithFrame:NSMakeRect(0, 0, 420, 220)];
    NSTextField *title = input(form, 6, @"Title", item[@"title"]);
    NSTextField *year = input(form, 5, @"Year", item[@"year"]);
    NSTextField *episode = input(form, 4, @"Episode", item[@"episode"]);
    episode.placeholderString = @"S01E03";
    NSTextView *desc = descriptionInput(form, item[@"description"]);
    NSButton *series = [NSButton checkboxWithTitle:@"Part of a series" target:nil action:nil];
    series.state = [item[@"kind"] isEqual:@"Series"] ? NSControlStateValueOn : NSControlStateValueOff;
    series.frame = NSMakeRect(98, 0, 300, 22);
    [form addSubview:series];
    title.nextKeyView = year;
    year.nextKeyView = episode;
    episode.nextKeyView = desc;
    desc.nextKeyView = series;
    a.accessoryView = form;
    a.window.initialFirstResponder = title;
    [a addButtonWithTitle:@"Cancel"];
    while (NSApp.isActive && a.runModal == NSAlertFirstButtonReturn) {
        NSString *name = clean(title), *release = clean(year), *code = clean(episode).uppercaseString;
        NSString *summary = [desc.string stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet];
        if (!name.length || name.length > 256 || summary.length > 2048) {
            a.window.initialFirstResponder = (!name.length || name.length > 256) ? (NSView *)title : desc;
            explain(@"Use a title of 1 to 256 characters and a description of up to 2,048 characters.");
            continue;
        }
        if (release.length && [release rangeOfString:@"^[0-9]{4}$" options:NSRegularExpressionSearch].location == NSNotFound) {
            a.window.initialFirstResponder = year;
            explain(@"Use a four-digit year or leave it blank.");
            continue;
        }
        if (code.length && [code rangeOfString:@"^S[0-9]{1,2}E[0-9]{1,3}$" options:NSRegularExpressionSearch].location == NSNotFound) {
            a.window.initialFirstResponder = episode;
            explain(@"Use an episode code such as S01E03 or leave it blank.");
            continue;
        }
        item[@"title"] = name;
        item[@"year"] = release;
        item[@"description"] = summary;
        item[@"episode"] = code;
        item[@"kind"] = code.length || series.state == NSControlStateValueOn ? @"Series" : @"Movie";
        return YES;
    }
    return NO;
}

// Match the desktop provider's two approved HTTPS hosts and 4 MiB response limit.
@interface LoomCatalogSearch : NSObject <NSURLSessionDataDelegate>
@property(nonatomic, strong) NSMutableData *body;
@property(atomic) BOOL finished;
@property(nonatomic) BOOL ok;
@end

@implementation LoomCatalogSearch
- (void)URLSession:(NSURLSession *)session task:(NSURLSessionTask *)task
    willPerformHTTPRedirection:(NSHTTPURLResponse *)response newRequest:(NSURLRequest *)request
    completionHandler:(void (^)(NSURLRequest *))completion {
    NSURL *url = request.URL;
    BOOL allowed = [url.scheme isEqual:@"https"] && !url.user && !url.password && (!url.port || url.port.integerValue == 443)
        && [@[@"v3-cinemeta.strem.io", @"cinemeta-catalogs.strem.io"] containsObject:url.host.lowercaseString];
    completion(allowed ? request : nil);
}
- (void)URLSession:(NSURLSession *)session dataTask:(NSURLSessionDataTask *)task didReceiveData:(NSData *)data {
    if (self.body.length + data.length > 4 * 1024 * 1024) { [task cancel]; return; }
    [self.body appendData:data];
}
- (void)URLSession:(NSURLSession *)session task:(NSURLSessionTask *)task didCompleteWithError:(NSError *)error {
    self.ok = !error && [(NSHTTPURLResponse *)task.response statusCode] == 200;
    self.finished = YES;
}
@end

static NSArray *catalogResults(NSString *query, NSString *kind) {
    if (!NSApp.isActive) return nil;
    NSString *encodedQuery = [query stringByAddingPercentEncodingWithAllowedCharacters:NSCharacterSet.alphanumericCharacterSet];
    NSString *endpoint = [NSString stringWithFormat:@"https://v3-cinemeta.strem.io/catalog/%@/top/search=%@.json", kind, encodedQuery];
    NSURLSessionConfiguration *config = NSURLSessionConfiguration.ephemeralSessionConfiguration;
    config.timeoutIntervalForResource = 12;
    config.HTTPShouldSetCookies = NO;
    config.HTTPCookieStorage = nil;
    config.URLCredentialStorage = nil;
    config.URLCache = nil;
    LoomCatalogSearch *delegate = [LoomCatalogSearch new];
    delegate.body = [NSMutableData data];
    NSURLSession *session = [NSURLSession sessionWithConfiguration:config delegate:delegate delegateQueue:nil];
    NSAlert *progress = dialog(@"Searching Cinemeta…", query, @"Cancel");
    NSModalSession modal = [NSApp beginModalSessionForWindow:progress.window];
    [[session dataTaskWithURL:[NSURL URLWithString:endpoint]] resume];
    BOOL canceled = NO;
    while (!delegate.finished) {
        if ([NSApp runModalSession:modal] != NSModalResponseContinue) { canceled = YES; break; }
        [NSThread sleepForTimeInterval:0.02];
    }
    [NSApp endModalSession:modal];
    [progress.window orderOut:nil];
    [session invalidateAndCancel];
    if (canceled) return nil;
    id json = delegate.ok ? [NSJSONSerialization JSONObjectWithData:delegate.body options:0 error:nil] : nil;
    if (![json isKindOfClass:NSDictionary.class] || ![json[@"metas"] isKindOfClass:NSArray.class]) {
        explain(@"Could not load results from Cinemeta. Try again later.");
        return nil;
    }
    return json[@"metas"];
}

static NSString *catalogText(id value, NSUInteger limit) {
    if (![value isKindOfClass:NSString.class] || [value length] > limit) return @"";
    return [value stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet];
}

static BOOL matchTitle(NSMutableDictionary *item) {
    NSString *kind = [item[@"kind"] isEqual:@"Series"] ? @"series" : @"movie";
    NSString *notice = [NSString stringWithFormat:@"Search sends the title below and the type (%@) to Cinemeta at v3-cinemeta.strem.io. You can edit the search first.", kind];
    NSAlert *search = dialog(@"Find on Cinemeta", notice, @"Search");
    NSView *form = [[NSView alloc] initWithFrame:NSMakeRect(0, 0, 420, 32)];
    NSTextField *field = input(form, 0, @"Title", item[@"title"]);
    search.accessoryView = form;
    search.window.initialFirstResponder = field;
    if (!confirm(search)) return NO;
    NSString *query = clean(field);
    if (!query.length || query.length > 180 || [query containsString:@"/"] || [query containsString:@"\\"]
        || [query rangeOfCharacterFromSet:NSCharacterSet.controlCharacterSet].location != NSNotFound) {
        explain(@"Enter a title of up to 180 characters without slashes or file paths.");
        return NO;
    }
    NSArray *results = catalogResults(query, kind);
    if (!results) return NO;
    NSPopUpButton *menu = [[NSPopUpButton alloc] initWithFrame:NSMakeRect(0, 0, 420, 30) pullsDown:NO];
    NSInteger best = -1;
    for (id row in results) {
        if (![row isKindOfClass:NSDictionary.class] || ![row[@"type"] isEqual:kind]) continue;
        NSString *name = catalogText(row[@"name"], 256), *code = catalogText(row[@"id"], 14);
        if (!name.length || [code rangeOfString:@"^tt[0-9]{5,12}$" options:NSRegularExpressionSearch].location == NSNotFound) continue;
        NSString *release = catalogText(row[@"releaseInfo"], 64);
        if (!release.length) release = catalogText(row[@"released"], 64);
        NSString *year = [release rangeOfString:@"^[0-9]{4}" options:NSRegularExpressionSearch].location == 0 ? [release substringToIndex:4] : @"";
        NSString *label = [NSString stringWithFormat:@"%@   %@   %@", name, year, code];
        if ([menu itemWithTitle:label]) continue;
        [menu addItemWithTitle:label];
        menu.lastItem.representedObject = @{@"title": name, @"year": year, @"description": catalogText(row[@"description"], 2048)};
        NSInteger score = ([name caseInsensitiveCompare:query] == NSOrderedSame ? 2 : 0) + (year.length && [year isEqual:item[@"year"]]);
        if (score > best) { best = score; [menu selectItem:menu.lastItem]; }
        if (menu.numberOfItems == 30) break;
    }
    if (!menu.numberOfItems) { explain(@"No matching titles. Try a shorter title or check the media type in Edit details."); return NO; }
    NSAlert *pick = dialog(@"Choose a match", @"Apply the title, year and description when available. Your poster and episode number will stay the same.", @"Apply");
    pick.accessoryView = menu;
    if (!confirm(pick)) return NO;
    NSDictionary *chosen = menu.selectedItem.representedObject;
    for (NSString *key in @[@"title", @"year", @"description"]) {
        if ([chosen[key] length]) item[key] = chosen[key];
    }
    return YES;
}

static BOOL choosePoster(NSMutableDictionary *item) {
    NSOpenPanel *panel = [NSOpenPanel openPanel];
    panel.allowedContentTypes = @[UTTypeJPEG, UTTypePNG, UTTypeWebP, UTTypeHEIC];
    panel.prompt = @"Use Poster";
    if (panel.runModal != NSModalResponseOK || !panel.URL.fileURL) return NO;
    CGImageSourceRef src = CGImageSourceCreateWithURL((__bridge CFURLRef)panel.URL, NULL);
    BOOL ok = src && CGImageSourceGetCount(src) > 0;
    if (src) CFRelease(src);
    if (!ok) {
        explain(@"LoomTV could not read this image.");
        return NO;
    }
    item[@"poster"] = panel.URL.path;
    return YES;
}

// Read local attributes only. Spotlight may not have indexed every container.
static void showInfo(NSString *path) {
    NSDictionary *attrs = [NSFileManager.defaultManager attributesOfItemAtPath:path error:nil];
    if (!attrs) { explain(@"The file is unavailable."); return; }
    NSString *size = [NSByteCountFormatter stringFromByteCount:attrs.fileSize countStyle:NSByteCountFormatterCountStyleFile];
    NSMutableArray *lines = [NSMutableArray arrayWithObject:[NSString stringWithFormat:@"%@   %@", path.pathExtension.uppercaseString, size]];
    MDItemRef file = MDItemCreate(NULL, (__bridge CFStringRef)path);
    if (file) {
        NSNumber *w = CFBridgingRelease(MDItemCopyAttribute(file, kMDItemPixelWidth));
        NSNumber *h = CFBridgingRelease(MDItemCopyAttribute(file, kMDItemPixelHeight));
        NSNumber *duration = CFBridgingRelease(MDItemCopyAttribute(file, kMDItemDurationSeconds));
        NSArray *codecs = CFBridgingRelease(MDItemCopyAttribute(file, kMDItemCodecs));
        NSNumber *rate = CFBridgingRelease(MDItemCopyAttribute(file, kMDItemTotalBitRate));
        if (w && h) [lines addObject:[NSString stringWithFormat:@"%@ × %@ pixels", w, h]];
        if (duration) {
            NSInteger n = duration.integerValue;
            [lines addObject:[NSString stringWithFormat:@"%ld:%02ld:%02ld", n / 3600, n / 60 % 60, n % 60]];
        }
        if ([codecs isKindOfClass:NSArray.class] && codecs.count) [lines addObject:[codecs componentsJoinedByString:@", "]];
        if (rate) [lines addObject:[NSString stringWithFormat:@"%.2f Mb/s", rate.doubleValue / 1000000]];
        CFRelease(file);
    }
    if (lines.count == 1) [lines addObject:@"macOS has no additional media details for this file."];
    if (attrs.fileModificationDate) [lines addObject:[NSString stringWithFormat:@"Modified %@", [NSDateFormatter localizedStringFromDate:attrs.fileModificationDate dateStyle:NSDateFormatterMediumStyle timeStyle:NSDateFormatterShortStyle]]];
    [lines addObject:path];
    [dialog(path.lastPathComponent, [lines componentsJoinedByString:@"\n"], @"Done") runModal];
}

static BOOL libraryDirectory(NSString *path, NSArray *roots) {
    for (NSString *root in roots) {
        if (!root.isAbsolutePath) continue;
        NSString *r = root.stringByResolvingSymlinksInPath;
        if ([path isEqual:r]) return YES;
        NSString *prefix = [r isEqual:@"/"] ? r : [r stringByAppendingString:@"/"];
        if (![path hasPrefix:prefix]) continue;
        BOOL visible = YES;
        for (NSString *part in [path substringFromIndex:prefix.length].pathComponents) {
            if ([part hasPrefix:@"."]) { visible = NO; break; }
        }
        if (visible) return YES;
    }
    return NO;
}

static int64_t encoded(NSDictionary *item, uint8_t *output, size_t capacity) {
    NSData *data = [NSJSONSerialization dataWithJSONObject:item options:0 error:nil];
    if (!data.length || data.length > capacity) return -1;
    memcpy(output, data.bytes, data.length);
    return (int64_t)data.length;
}

static int64_t organize(NSMutableDictionary *item, NSArray *roots, uint8_t *output, size_t capacity) {
    NSString *source = item[@"path"];
    NSString *dir = source.stringByDeletingLastPathComponent.stringByResolvingSymlinksInPath;
    struct stat original;
    if (!libraryDirectory(dir, roots) || lstat(source.fileSystemRepresentation, &original) || !S_ISREG(original.st_mode)) return -1;
    NSString *title = item[@"title"];
    if ([item[@"year"] length]) title = [title stringByAppendingFormat:@" (%@)", item[@"year"]];
    if ([item[@"episode"] length]) title = [title stringByAppendingFormat:@" %@", item[@"episode"]];
    NSCharacterSet *invalid = [NSCharacterSet characterSetWithCharactersInString:@"/:\\"];
    title = [[title componentsSeparatedByCharactersInSet:invalid] componentsJoinedByString:@"-"];
    NSAlert *a = dialog(@"Rename or move", @"Keep the extension. To move the file, choose an existing directory in your library.", @"Review");
    NSView *form = [[NSView alloc] initWithFrame:NSMakeRect(0, 0, 420, 64)];
    NSTextField *name = input(form, 1, @"New name", title);
    NSButton *move = [NSButton checkboxWithTitle:@"Choose another folder" target:nil action:nil];
    move.frame = NSMakeRect(98, 0, 320, 22);
    [form addSubview:move];
    a.accessoryView = form;
    a.window.initialFirstResponder = name;
    if (!confirm(a)) return 0;
    NSString *stem = clean(name);
    if (!stem.length || [stem hasPrefix:@"."] || [stem rangeOfCharacterFromSet:invalid].location != NSNotFound ||
        [stem rangeOfCharacterFromSet:NSCharacterSet.controlCharacterSet].location != NSNotFound) {
        explain(@"Use a visible filename without slashes, colons or control characters.");
        return 0;
    }
    NSString *targetDir = dir;
    if (move.state == NSControlStateValueOn) {
        NSOpenPanel *chooser = [NSOpenPanel openPanel];
        chooser.canChooseFiles = NO;
        chooser.canChooseDirectories = YES;
        chooser.canCreateDirectories = NO;
        chooser.directoryURL = [NSURL fileURLWithPath:dir isDirectory:YES];
        if (chooser.runModal != NSModalResponseOK || !chooser.URL.fileURL) return 0;
        targetDir = chooser.URL.path.stringByResolvingSymlinksInPath;
        if (!libraryDirectory(targetDir, roots)) {
            explain(@"Choose a visible folder inside your library.");
            return 0;
        }
    }
    NSString *leaf = [stem stringByAppendingPathExtension:source.pathExtension];
    if (!leaf || ![leaf isEqual:leaf.lastPathComponent]) return -1;
    NSString *dest = [targetDir stringByAppendingPathComponent:leaf];
    if ([source isEqual:dest]) { explain(@"The file already has this name and location."); return 0; }
    NSString *message = [NSString stringWithFormat:@"From\n%@\n\nTo\n%@\n\nOnly the video will move. Separate subtitles and artwork will stay in their original folder.", source, dest];
    NSAlert *review = dialog(@"Move this video?", message, @"Cancel");
    [review addButtonWithTitle:@"Move Video"];
    if (review.runModal != NSAlertSecondButtonReturn) return 0;
    item[@"path"] = dest;
    if ([item[@"description"] isEqual:source.lastPathComponent]) item[@"description"] = leaf;
    int64_t n = encoded(item, output, capacity);
    if (n <= 0) return -1;

    // Pin both directories and recheck the source after confirmation. RENAME_EXCL
    // atomically refuses occupied destinations, including broken symlinks.
    int from = open(dir.fileSystemRepresentation, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
    int to = open(targetDir.fileSystemRepresentation, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
    struct stat current;
    NSString *oldName = source.lastPathComponent;
    BOOL same = from >= 0 && to >= 0 && fstatat(from, oldName.fileSystemRepresentation, &current, AT_SYMLINK_NOFOLLOW) == 0 &&
        current.st_dev == original.st_dev && current.st_ino == original.st_ino && S_ISREG(current.st_mode);
    BOOL moved = same && renameatx_np(from, oldName.fileSystemRepresentation, to, leaf.fileSystemRepresentation, RENAME_EXCL) == 0;
    int error = errno;
    if (from >= 0) close(from);
    if (to >= 0) close(to);
    if (!moved) {
        explain(!same ? @"The file changed or the folder is unavailable. Refresh and try again." :
            error == EEXIST ? @"A file already uses that name. Choose another name." :
            error == EXDEV ? @"Choose a folder on the same disk as the video." :
            @"Could not move this file. Check the name and folder permissions.");
        return 0;
    }
    return n;
}

int64_t loom_metadata_present(uint64_t mode, const uint8_t *input, size_t length,
                              const uint8_t *config, size_t configLength, uint8_t *output, size_t capacity) {
    @autoreleasepool {
        if (!LoomCanPresentForm()) return 0;
        NSMutableDictionary *item = [NSJSONSerialization JSONObjectWithData:[NSData dataWithBytes:input length:length]
                                                                     options:NSJSONReadingMutableContainers error:nil];
        if (![item isKindOfClass:NSMutableDictionary.class]) return -1;
        NSString *path = item[@"path"];
        if (!path.absolutePath) return -1;
        switch (mode) {
            case 1: if (!editDetails(item)) return 0; break;
            case 2: if (!choosePoster(item)) return 0; break;
            case 3: showInfo(path); return 0;
            case 4:
                [NSWorkspace.sharedWorkspace activateFileViewerSelectingURLs:@[[NSURL fileURLWithPath:path]]];
                return 0;
            case 5: {
                NSArray *roots = [NSJSONSerialization JSONObjectWithData:[NSData dataWithBytes:config length:configLength] options:0 error:nil];
                if (![roots isKindOfClass:NSArray.class]) return -1;
                return organize(item, roots, output, capacity);
            }
            case 6:
                if (!confirm(dialog(@"Reset local details?", @"LoomTV will use the filename and nearby artwork again.", @"Reset"))) return 0;
                break;
            case 7: if (!matchTitle(item)) return 0; break;
            default: return -1;
        }
        return encoded(item, output, capacity);
    }
}

// The stream and all accesses to pendingAt run on the application's main queue.
static FSEventStreamRef stream;
static NSTimeInterval pendingAt;

static void receivedChanges(ConstFSEventStreamRef source, void *context, size_t count, void *paths,
                            const FSEventStreamEventFlags flags[], const FSEventStreamEventId ids[]) {
    if (source == stream && count) pendingAt = NSProcessInfo.processInfo.systemUptime + 1.5;
}

void loom_metadata_stop(void) {
    if (stream) {
        FSEventStreamStop(stream);
        FSEventStreamInvalidate(stream);
        FSEventStreamRelease(stream);
        stream = NULL;
    }
    pendingAt = 0;
}

int32_t loom_metadata_watch(const uint8_t *data, size_t count) {
    @autoreleasepool {
        loom_metadata_stop();
        NSArray *roots = [NSJSONSerialization JSONObjectWithData:[NSData dataWithBytes:data length:count] options:0 error:nil];
        if (![roots isKindOfClass:NSArray.class]) return -1;
        if (!roots.count) return 0;
        NSMutableArray *paths = [NSMutableArray array];
        for (NSString *path in roots) {
            if (!path.absolutePath) return -1;
            [paths addObject:path.stringByResolvingSymlinksInPath];
        }
        stream = FSEventStreamCreate(NULL, receivedChanges, NULL, (__bridge CFArrayRef)paths, kFSEventStreamEventIdSinceNow,
                                    1.0, kFSEventStreamCreateFlagWatchRoot | kFSEventStreamCreateFlagIgnoreSelf);
        if (!stream) return -1;
        FSEventStreamSetDispatchQueue(stream, dispatch_get_main_queue());
        if (!FSEventStreamStart(stream)) {
            FSEventStreamInvalidate(stream);
            FSEventStreamRelease(stream);
            stream = NULL;
            return -1;
        }
        return 0;
    }
}

int32_t loom_metadata_changed(void) {
    @autoreleasepool {
        if (!pendingAt || NSProcessInfo.processInfo.systemUptime < pendingAt) return 0;
        pendingAt = 0;
        return 1;
    }
}
