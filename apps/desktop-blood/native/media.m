#import "form_input.h"
#import <UniformTypeIdentifiers/UniformTypeIdentifiers.h>
#import <Quartz/Quartz.h>

static NSString *stringFrom(const uint8_t *data, size_t count) {
    return [[NSString alloc] initWithBytes:data length:count encoding:NSUTF8StringEncoding];
}

static uint64_t copyResult(NSString *value, uint8_t *out, size_t capacity) {
    NSData *bytes = [value dataUsingEncoding:NSUTF8StringEncoding];
    if (!bytes.length || bytes.length > capacity) return 0;
    memcpy(out, bytes.bytes, bytes.length);
    return bytes.length;
}

// Called serially during XMLTV import. Autoupdating settings pick up the
// system's locale and time zone on the next import.
uint64_t loom_media_clock(uint64_t seconds, uint8_t *out, size_t capacity) {
    @autoreleasepool {
        static NSDateFormatter *clock;
        if (!clock) {
            clock = [[NSDateFormatter alloc] init];
            clock.locale = NSLocale.autoupdatingCurrentLocale;
            clock.timeZone = NSTimeZone.localTimeZone;
            clock.dateStyle = NSDateFormatterNoStyle;
            clock.timeStyle = NSDateFormatterShortStyle;
        }
        NSDate *instant = [NSDate dateWithTimeIntervalSince1970:(NSTimeInterval)seconds];
        return copyResult([clock stringFromDate:instant], out, capacity);
    }
}

static NSURL *secureURL(NSString *text) {
    NSURLComponents *parts = [NSURLComponents componentsWithString:text];
    if (![parts.scheme.lowercaseString isEqual:@"https"] || !parts.host.length ||
        parts.user || parts.password || parts.fragment || [text containsString:@"\\"]) return nil;
    return parts.URL;
}

// URL prompts keep playlist addresses and access parameters out of the catalog.
uint64_t loom_media_input(uint64_t kind, uint8_t *out, size_t capacity) {
    @autoreleasepool {
        if (!LoomCanPresentForm()) return 0;
        if (kind == 0 || kind == 8) {
            NSOpenPanel *panel = NSOpenPanel.openPanel;
            panel.allowedContentTypes = kind == 8 ? @[UTTypeXML, [UTType typeWithFilenameExtension:@"xmltv"]] : @[[UTType typeWithFilenameExtension:@"m3u"],
                                          [UTType typeWithFilenameExtension:@"m3u8"]];
            if ([panel runModal] != NSModalResponseOK || !panel.URL.fileURL) return 0;
            return copyResult(panel.URL.path, out, capacity);
        }
        NSArray *titles = @[@"", @"Open an M3U playlist", @"Play an HTTPS stream", @"Download a video",
                            @"Browse an add-on", @"Search Cinemeta", @"Search add-on catalog", @"Load an XMLTV guide"];
        if (kind >= titles.count) return 0;
        NSAlert *prompt = NSAlert.new;
        prompt.messageText = titles[kind];
        prompt.informativeText = kind == 6 ? @"Send this search to the selected catalog provider." :
            kind == 5 ? @"Send this title to Cinemeta to find matching movies or series." :
            kind == 4 ? @"Enter a trusted https:// or stremio:// manifest link. LoomTV uses HTTPS for catalogs and streams." :
            @"Enter an HTTPS address you trust. LoomTV only keeps the address for this session.";
        NSTextField *input = [[LoomFormField alloc] initWithFrame:NSMakeRect(0, 0, 400, 26)];
        input.placeholderString = (kind == 5 || kind == 6) ? @"Title" : kind == 4 ? @"https://example.org/manifest.json" : @"https://";
        input.accessibilityLabel = (kind == 5 || kind == 6) ? @"Title" : @"HTTPS address";
        prompt.accessoryView = input;
        BOOL titleSearch = kind == 5 || kind == 6;
        [prompt addButtonWithTitle:titleSearch ? @"Search" : @"Continue"];
        [prompt addButtonWithTitle:@"Cancel"];
        prompt.window.initialFirstResponder = input;
        while (NSApp.isActive && [prompt runModal] == NSAlertFirstButtonReturn) {
            NSString *text = [input.stringValue stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet];
            if (kind == 4 && [text.lowercaseString hasPrefix:@"stremio://"]) {
                text = [@"https://" stringByAppendingString:[text substringFromIndex:@"stremio://".length]];
            }
            if (!titleSearch && !secureURL(text)) {
                prompt.informativeText = @"Enter an HTTPS address without a username, password or fragment.";
                continue;
            }
            if (titleSearch && !text.length) {
                prompt.informativeText = @"Enter a title to search.";
                continue;
            }
            if (titleSearch) text = [text stringByAddingPercentEncodingWithAllowedCharacters:NSCharacterSet.alphanumericCharacterSet];
            uint64_t size = copyResult(text, out, capacity);
            if (size) {
                input.stringValue = @"";
                return size;
            }
            prompt.informativeText = titleSearch ? @"Use a shorter search." : @"Use a shorter address.";
        }
        input.stringValue = @"";
        return 0;
    }
}

@interface LoomTransfer : NSObject <NSURLSessionDownloadDelegate, NSURLSessionDataDelegate>
@property(nonatomic,strong) NSURLSession *session;
@property(nonatomic,strong) NSURLSessionTask *task;
@property(nonatomic,strong) NSMutableData *body;
@property(nonatomic,strong) NSURL *target;
@property(nonatomic) int64_t result;
@property(nonatomic) BOOL poster;
@end

static LoomTransfer *feed;
static LoomTransfer *movie;
// Modes 3 through 6 fetch only the visible, explicitly requested catalog page.
// Keep the files private and release them together when the page closes.
static LoomTransfer *covers[4];
static NSMutableArray<NSURL *> *coverFiles;

static BOOL coverMode(uint64_t mode) { return mode >= 3 && mode <= 6; }

static uint64_t takeCover(LoomTransfer *job, uint8_t *out, size_t capacity) {
    if (job.result != 1) return 0;
    NSString *mime = job.task.response.MIMEType.lowercaseString;
    if (!mime || ![@[@"image/jpeg", @"image/png", @"image/webp", @"image/avif"] containsObject:mime]) return 0;
    NSString *name = [@"loom-cover-" stringByAppendingString:NSUUID.UUID.UUIDString];
    NSURL *file = [NSURL fileURLWithPath:[NSTemporaryDirectory() stringByAppendingPathComponent:name]];
    if (![job.body writeToURL:file options:NSDataWritingWithoutOverwriting error:nil]) return 0;
    if (!coverFiles) coverFiles = NSMutableArray.array;
    [coverFiles addObject:file];
    return copyResult(file.path, out, capacity);
}

@implementation LoomTransfer
- (void)URLSession:(NSURLSession *)session task:(NSURLSessionTask *)task
    willPerformHTTPRedirection:(NSHTTPURLResponse *)response newRequest:(NSURLRequest *)request
    completionHandler:(void (^)(NSURLRequest *))complete {
    complete(!self.poster && secureURL(request.URL.absoluteString) ? request : nil);
}
- (void)URLSession:(NSURLSession *)session dataTask:(NSURLSessionDataTask *)task didReceiveData:(NSData *)data {
    if (data.length + self.body.length > 4194304) {
        self.result = -2;
        [task cancel];
    } else [self.body appendData:data];
}
- (void)URLSession:(NSURLSession *)session downloadTask:(NSURLSessionDownloadTask *)task
    didFinishDownloadingToURL:(NSURL *)location {
    NSInteger status = [(NSHTTPURLResponse *)task.response statusCode];
    if (status != 200 || !task.countOfBytesReceived || [task.response.MIMEType hasPrefix:@"text/"]) {
        self.result = -1;
        return;
    }
    // moveItem never overwrites a file, even if one was created after the picker closed.
    self.result = [NSFileManager.defaultManager moveItemAtURL:location toURL:self.target error:nil] ? 1 : -3;
}
- (void)URLSession:(NSURLSession *)session task:(NSURLSessionTask *)task didCompleteWithError:(NSError *)error {
    NSInteger status = [(NSHTTPURLResponse *)task.response statusCode];
    if (!self.result) self.result = !error && status == 200 && self.body.length ? 1 : -1;
    [session finishTasksAndInvalidate];
}
@end

static void cancelJob(LoomTransfer *job) {
    [job.session invalidateAndCancel];
}

void loom_media_cancel(uint64_t download) {
    if (download == 7) {
        for (int i = 0; i < 4; ++i) { cancelJob(covers[i]); covers[i] = nil; }
        for (NSURL *file in coverFiles) [NSFileManager.defaultManager removeItemAtURL:file error:nil];
        coverFiles = nil;
    } else if (coverMode(download)) {
        cancelJob(covers[download-3]);
        covers[download-3] = nil;
    } else if (download == 1) { cancelJob(movie); movie = nil; }
    else { cancelJob(feed); feed = nil; }
}
void loom_media_shutdown(void) {
    loom_media_cancel(0);
    loom_media_cancel(1);
    loom_media_cancel(7);
}

int64_t loom_media_start(const uint8_t *url, size_t length, uint64_t download) {
    @autoreleasepool {
        NSURL *address = secureURL(stringFrom(url, length));
        if (!address || (download > 1 && !coverMode(download))) return -1;
        LoomTransfer *job = LoomTransfer.new;
        job.poster = coverMode(download);
        if (download == 1) {
            if (!LoomCanPresentForm()) return 0;
            if (movie) return -2;
            NSSavePanel *picker = NSSavePanel.savePanel;
            picker.message = @"Save a direct video file under a new name. Existing files are never replaced.";
            NSArray *extensions = @[@"mp4", @"mkv", @"mov", @"webm", @"m4v", @"avi", @"ts"];
            NSString *ext = [extensions containsObject:address.pathExtension.lowercaseString] ? address.pathExtension.lowercaseString : @"mp4";
            picker.allowedContentTypes = @[[UTType typeWithFilenameExtension:ext]];
            picker.nameFieldStringValue = [@"Video." stringByAppendingString:ext];
            if ([picker runModal] != NSModalResponseOK) return 0;
            if (![extensions containsObject:picker.URL.pathExtension.lowercaseString] ||
                [NSFileManager.defaultManager fileExistsAtPath:picker.URL.path]) return -3;
            job.target = picker.URL;
        }
        NSURLSessionConfiguration *cfg = NSURLSessionConfiguration.ephemeralSessionConfiguration;
        cfg.timeoutIntervalForRequest = 30;
        cfg.URLCache = nil;
        cfg.HTTPCookieStorage = nil;
        cfg.URLCredentialStorage = nil;
        job.session = [NSURLSession sessionWithConfiguration:cfg delegate:job delegateQueue:NSOperationQueue.mainQueue];
        if (download == 1) {
            movie = job;
            job.task = [job.session downloadTaskWithURL:address];
        } else {
            loom_media_cancel(download);
            if (job.poster) covers[download-3] = job;
            else feed = job;
            job.body = NSMutableData.data;
            job.task = [job.session dataTaskWithURL:address];
        }
        [job.task resume];
        return 1;
    }
}

int64_t loom_media_poll(uint64_t download) {
    if (download == 2) return (int64_t)NSDate.date.timeIntervalSince1970;
    LoomTransfer *job = coverMode(download) ? covers[download-3] : download ? movie : feed;
    if (!job) return -1;
    if (job.result) return job.result;
    int64_t total = job.task.countOfBytesExpectedToReceive;
    return total > 0 ? 2 + (int64_t)(100.0 * job.task.countOfBytesReceived / total) : 0;
}

uint64_t loom_media_take(uint64_t download, uint8_t *out, size_t capacity) {
    if (coverMode(download)) {
        uint64_t n = takeCover(covers[download-3], out, capacity);
        covers[download-3] = nil;
        return n;
    }
    if (download) {
        uint64_t n = copyResult(movie.target.path, out, capacity);
        movie = nil;
        return n;
    }
    NSData *data = feed.body;
    feed = nil;
    if (!data.length || data.length > capacity) return 0;
    memcpy(out, data.bytes, data.length);
    return data.length;
}

uint64_t loom_media_local(const uint8_t *path, size_t length, uint8_t *out, size_t capacity) {
    @autoreleasepool {
        NSString *file = stringFrom(path, length);
        NSNumber *size = [NSFileManager.defaultManager attributesOfItemAtPath:file error:nil][NSFileSize];
        if (!size || size.unsignedLongLongValue > capacity) return 0;
        NSData *data = [NSData dataWithContentsOfFile:file options:NSDataReadingMappedIfSafe error:nil];
        if (data.length > capacity) return 0;
        [data getBytes:out length:data.length];
        return data.length;
    }
}

@interface LoomPreview : NSObject <QLPreviewPanelDataSource, QLPreviewPanelDelegate>
@property(nonatomic,strong) NSURL *url;
@end
@implementation LoomPreview
- (NSInteger)numberOfPreviewItemsInPreviewPanel:(QLPreviewPanel *)panel { return 1; }
- (id<QLPreviewItem>)previewPanel:(QLPreviewPanel *)panel previewItemAtIndex:(NSInteger)index { return self.url; }
@end
static LoomPreview *preview;

void loom_media_show(const uint8_t *path, size_t length, uint64_t reveal) {
    if (!LoomCanPresentForm()) return;
    NSString *name = stringFrom(path, length);
    if (!name.absolutePath) return;
    NSURL *url = [NSURL fileURLWithPath:name];
    if (reveal) { [NSWorkspace.sharedWorkspace activateFileViewerSelectingURLs:@[url]]; return; }
    if (!preview) preview = LoomPreview.new;
    preview.url = url;
    QLPreviewPanel *panel = QLPreviewPanel.sharedPreviewPanel;
    panel.dataSource = preview;
    panel.delegate = preview;
    [panel reloadData];
    [panel makeKeyAndOrderFront:nil];
}
