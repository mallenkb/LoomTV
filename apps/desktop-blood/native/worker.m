#import "provider_key.h"
#import <AppKit/AppKit.h>
#import <Foundation/Foundation.h>
#include <fcntl.h>

// Background jobs run a bundled Node script. The request goes in on stdin and one
// JSON document comes back on stdout, so paths and keys never reach a command line.
// Every entry point is called from the UI thread. Pipes drain on their own queue.
enum { SLOTS = 19 };
@interface LoomJob : NSObject
@property NSTask *task;
@property (atomic) BOOL finished;
@property (atomic) NSData *result;
@end
@implementation LoomJob
@end
static LoomJob *jobs[SLOTS];

void loom_worker_cancel(uint64_t slot) {
    if (slot >= SLOTS || !jobs[slot]) return;
    if (jobs[slot].task.running) [jobs[slot].task terminate];
    jobs[slot] = nil;
}

int32_t loom_worker_start(uint64_t slot, const uint8_t *name, size_t name_length,
                          const uint8_t *bytes, size_t count) {
    @autoreleasepool {
        if (slot >= SLOTS || !name_length || name_length > 40 || count > 16777216) return 0;
        NSString *script = [[NSString alloc] initWithBytes:name length:name_length encoding:NSUTF8StringEncoding];
        NSCharacterSet *other = [[NSCharacterSet characterSetWithCharactersInString:@"abcdefghijklmnopqrstuvwxyz-"] invertedSet];
        if (!script || [script rangeOfCharacterFromSet:other].location != NSNotFound) return 0;
        NSData *request = [NSData dataWithBytes:bytes length:count];
        if ([script isEqual:@"details"] || [script isEqual:@"enrich"]) {
            id raw = [NSJSONSerialization JSONObjectWithData:request options:NSJSONReadingMutableContainers error:nil];
            if (![raw isKindOfClass:NSMutableDictionary.class]) return 0;
            NSMutableDictionary *payload = raw;
            [payload removeObjectForKey:@"api_key"];
            NSString *provider = payload[@"provider"];
            BOOL supplemental = [provider isEqual:@"fanart"] || [provider isEqual:@"mdblist"];
            if (supplemental == [script isEqual:@"enrich"] && LoomKeyQuery(provider)) payload[@"api_key"] = LoomReadKey(provider) ?: @"";
            request = [NSJSONSerialization dataWithJSONObject:payload options:0 error:nil];
            if (!request) return 0;
        }
        // Automatic lookups run unasked, so they skip a key that macOS would ask about.
        if ([script isEqual:@"lookup"]) {
            id raw = [NSJSONSerialization JSONObjectWithData:request options:NSJSONReadingMutableContainers error:nil];
            if (![raw isKindOfClass:NSMutableDictionary.class]) return 0;
            NSMutableDictionary *payload = raw, *keys = [NSMutableDictionary dictionary];
            if ([payload[@"online"] isEqual:@YES]) {
                for (NSString *provider in @[@"tmdb", @"tvdb", @"omdb", @"fanart", @"mdblist"])
                    keys[provider] = LoomReadKeyQuietly(provider) ?: @"";
            }
            payload[@"keys"] = keys;
            request = [NSJSONSerialization dataWithJSONObject:payload options:0 error:nil];
            if (!request) return 0;
        }
        // Discover gets the TMDB key for its fixed catalog hosts, never an add-on.
        if ([script isEqual:@"discover"]) {
            NSMutableDictionary *payload = [NSJSONSerialization JSONObjectWithData:request options:NSJSONReadingMutableContainers error:nil];
            if (![payload isKindOfClass:NSMutableDictionary.class]) return 0;
            [payload removeObjectForKey:@"tmdb"];
            if ([@[@"browse", @"options", @"detail"] containsObject:payload[@"cmd"] ?: payload[@"do"] ?: @""]) payload[@"tmdb"] = LoomReadKeyQuietly(@"tmdb") ?: @"";
            request = [NSJSONSerialization dataWithJSONObject:payload options:0 error:nil];
            if (!request) return 0;
        }
        loom_worker_cancel(slot);
        NSURL *root = [NSBundle.mainBundle.resourceURL URLByAppendingPathComponent:@"Server/workers"];
        NSURL *entry = [root URLByAppendingPathComponent:[script stringByAppendingString:@".mjs"]];
        if (![NSFileManager.defaultManager isReadableFileAtPath:entry.path]) return 0;
        NSTask *task = [NSTask new];
        NSPipe *input = [NSPipe pipe], *output = [NSPipe pipe];
        task.executableURL = [NSBundle.mainBundle.bundleURL URLByAppendingPathComponent:@"Contents/Helpers/loom-node"];
        task.arguments = @[@"--no-warnings", entry.path];
        NSMutableDictionary *env = [@{@"PATH": @"/usr/bin:/bin", @"LANG": @"en_US.UTF-8", @"HOME": NSHomeDirectory(),
                                      @"TMPDIR": NSTemporaryDirectory()} mutableCopy];
        for (NSString *key in @[@"XDG_STATE_HOME", @"LOOMTV_DATA_DIR"]) {
            NSString *value = NSProcessInfo.processInfo.environment[key];
            if (value) env[key] = value;
        }
        task.environment = env;
        task.qualityOfService = NSQualityOfServiceUtility;
        task.standardInput = input;
        task.standardOutput = output;
        task.standardError = NSFileHandle.fileHandleWithNullDevice;
        if (![task launchAndReturnError:nil]) return 0;
        LoomJob *job = [LoomJob new];
        job.task = task;
        jobs[slot] = job;
        NSFileHandle *writer = input.fileHandleForWriting, *reader = output.fileHandleForReading;
        fcntl(writer.fileDescriptor, F_SETNOSIGPIPE, 1);
        dispatch_queue_t queue = dispatch_get_global_queue(QOS_CLASS_UTILITY, 0);
        dispatch_async(queue, ^{
            [writer writeData:request error:nil];
            [writer closeAndReturnError:nil];
        });
        dispatch_async(queue, ^{
            NSMutableData *data = [NSMutableData data];
            while (true) {
                @autoreleasepool {
                    NSData *chunk = [reader readDataUpToLength:65536 error:nil];
                    if (!chunk || data.length + chunk.length > 67108864) {
                        if (task.running) [task terminate];
                        data = nil;
                        break;
                    }
                    if (!chunk.length) break;
                    [data appendData:chunk];
                }
            }
            [reader closeAndReturnError:nil];
            [task waitUntilExit];
            if (task.terminationReason == NSTaskTerminationReasonExit && task.terminationStatus == 0 &&
                data.length) job.result = data;
            job.finished = YES;
        });
        return 1;
    }
}

// Zero while running, the byte count when ready, and -1 when idle or failed.
int64_t loom_worker_size(uint64_t slot) {
    if (slot >= SLOTS || !jobs[slot]) return -1;
    if (!jobs[slot].finished) return 0;
    NSData *data = jobs[slot].result;
    if (data) return (int64_t)data.length;
    jobs[slot] = nil;
    return -1;
}

// A confirmed file operation gets a short grace period on app exit.
void loom_worker_wait(uint64_t slot) {
    if (slot >= SLOTS || !jobs[slot]) return;
    for (unsigned i = 0; i < 200 && !jobs[slot].finished; i++)
        [NSThread sleepForTimeInterval:0.01];
}

int64_t loom_worker_take(uint64_t slot, uint8_t *out, size_t capacity) {
    if (slot >= SLOTS || !jobs[slot].finished) return -1;
    NSData *data = jobs[slot].result;
    jobs[slot] = nil;
    if (!data || data.length > capacity) return -1;
    memcpy(out, data.bytes, data.length);
    return (int64_t)data.length;
}

uint64_t loom_worker_now(void) { return (uint64_t)time(NULL); }

// Opens trailers and provider pages in the default browser.
void loom_worker_open(const uint8_t *text, size_t length) {
    @autoreleasepool {
        NSString *link = [[NSString alloc] initWithBytes:text length:length encoding:NSUTF8StringEncoding];
        NSURL *url = link ? [NSURL URLWithString:link] : nil;
        if ([url.scheme.lowercaseString isEqualToString:@"https"] && url.host.length && !url.user && !url.password) [NSWorkspace.sharedWorkspace openURL:url];
    }
}
