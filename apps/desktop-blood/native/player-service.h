// Optional read-only stream API from libmpv/stream_cb.h. Resolve it only
// on a dedicated engine for a file explicitly selected in the service UI.
#import <objc/runtime.h>

typedef struct {
    void *cookie;
    int64_t (*read)(void *, char *, uint64_t);
    int64_t (*seek)(void *, int64_t);
    int64_t (*size)(void *);
    void (*close)(void *);
    void (*cancel)(void *);
} LoomStreamInfo;
typedef int (*LoomStreamOpen)(void *, char *, LoomStreamInfo *);

@interface LoomServiceFile : NSObject {
@public
    NSTask *task;
    NSFileHandle *reader, *writer;
    NSData *buffer;
    int64_t start, position, size;
}
@end
@implementation LoomServiceFile
@end

static int64_t serviceSeek(void *cookie, int64_t offset) {
    LoomServiceFile *file = (__bridge LoomServiceFile *)cookie;
    if (offset < 0 || offset > file->size) return -1;
    return file->position = offset;
}

static int64_t serviceSize(void *cookie) {
    return ((__bridge LoomServiceFile *)cookie)->size;
}

static void serviceCancel(void *cookie) {
    NSTask *worker = ((__bridge LoomServiceFile *)cookie)->task;
    if (worker.running) [worker terminate];
}

static void serviceClose(void *cookie) {
    serviceCancel(cookie);
    LoomServiceFile *file = (__bridge_transfer LoomServiceFile *)cookie;
    [file->writer closeAndReturnError:NULL];
    [file->reader closeAndReturnError:NULL];
}

static int64_t serviceRead(void *cookie, char *bytes, uint64_t count) {
    @autoreleasepool {
        LoomServiceFile *file = (__bridge LoomServiceFile *)cookie;
        if (!count || file->position == file->size) return 0;
        if (file->position < file->start || file->position - file->start >= (int64_t)file->buffer.length) {
            NSUInteger length = MIN(1048576LL, file->size - file->position);
            NSString *line = [NSString stringWithFormat:@"{\"offset\":%lld,\"length\":%lu}\n", file->position, (unsigned long)length];
            if (![file->writer writeData:[line dataUsingEncoding:NSUTF8StringEncoding] error:NULL]) return -1;
            NSMutableData *data = [NSMutableData dataWithCapacity:length];
            while (data.length < length) {
                NSData *part = [file->reader readDataUpToLength:length - data.length error:NULL];
                if (!part.length) return -1;
                [data appendData:part];
            }
            file->buffer = data;
            file->start = file->position;
        }
        NSUInteger offset = file->position - file->start;
        NSUInteger length = MIN(count, file->buffer.length - offset);
        [file->buffer getBytes:bytes range:NSMakeRange(offset, length)];
        file->position += length;
        return length;
    }
}

static NSDictionary *serviceSelection(NSString *uri) {
    if (!uri || uri.length > 88 || [uri rangeOfString:@"^loomservice://[a-f0-9]{40}/[0-9]{1,5}/[1-9][0-9]{0,15}\\z"
                                              options:NSRegularExpressionSearch].location == NSNotFound) return nil;
    NSArray<NSString *> *parts = [uri componentsSeparatedByString:@"/"];
    if (parts[3].integerValue > 65535 || parts[4].longLongValue > 9007199254740991LL) return nil;
    return @{@"id": parts[2], @"number": @(parts[3].integerValue), @"size": @(parts[4].longLongValue)};
}

static int serviceOpen(void *context, char *uri, LoomStreamInfo *info) {
    @autoreleasepool {
        if (!context || !uri || strcmp(uri, "loomservice://selected")) return -1;
        NSDictionary *selection = (__bridge NSDictionary *)context;
        NSBundle *bundle = NSBundle.mainBundle;
        NSURL *script = [bundle.resourceURL URLByAppendingPathComponent:@"Server/workers/stremio-file.mjs"];
        if (![NSFileManager.defaultManager isReadableFileAtPath:script.path]) return -1;
        LoomServiceFile *file = [LoomServiceFile new];
        file->size = [selection[@"size"] longLongValue];
        NSTask *task = [NSTask new];
        task.executableURL = [bundle.bundleURL URLByAppendingPathComponent:@"Contents/Helpers/loom-node"];
        task.arguments = @[@"--no-warnings", script.path];
        task.environment = @{@"PATH": @"/usr/bin:/bin"};
        NSPipe *input = [NSPipe pipe], *output = [NSPipe pipe];
        task.standardInput = input;
        task.standardOutput = output;
        task.standardError = NSFileHandle.fileHandleWithNullDevice;
        if (![task launchAndReturnError:NULL]) return -1;
        file->task = task;
        file->writer = input.fileHandleForWriting;
        file->reader = output.fileHandleForReading;
        fcntl(file->writer.fileDescriptor, F_SETNOSIGPIPE, 1);
        NSMutableData *request = [[NSJSONSerialization dataWithJSONObject:selection options:0 error:NULL] mutableCopy];
        [request appendBytes:"\n" length:1];
        if (![file->writer writeData:request error:NULL]) { [task terminate]; return -1; }
        *info = (LoomStreamInfo){ (__bridge_retained void *)file, serviceRead, serviceSeek, serviceSize, serviceClose, serviceCancel };
        return 0;
    }
}

static BOOL setupServicePlayback(LMEngine *engine, NSString *uri) {
    static char key;
    NSDictionary *selection = serviceSelection(uri);
    if (!selection || objc_getAssociatedObject(engine, &key)) return NO;
    int (*add)(mpv_handle *, const char *, void *, LoomStreamOpen) = dlsym(engine->library, "mpv_stream_cb_add_ro");
    if (!add) return NO;
    // Bind exactly one file for the engine's lifetime. Do not put its
    // provider hash on the mpv playlist, in its title, or in command logs.
    objc_setAssociatedObject(engine, &key, selection, OBJC_ASSOCIATION_RETAIN_NONATOMIC);
    return add(engine->player, "loomservice", (__bridge void *)selection, serviceOpen) >= 0;
}
