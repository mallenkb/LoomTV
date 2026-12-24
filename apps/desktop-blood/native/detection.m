#import <Foundation/Foundation.h>

// The runner serializes these entry points. Paths travel only through an
// anonymous pipe so neither the worker command line nor any log contains them.
static NSTask *analysis;
static NSPipe *results;

void loom_detection_cancel(void) {
    @autoreleasepool {
        if (analysis.running) [analysis terminate];
        analysis = nil;
        results = nil;
    }
}

int32_t loom_detection_start(const uint8_t *bytes, size_t count) {
    @autoreleasepool {
        loom_detection_cancel();
        if (!count || count > 16384) return 0;
        NSURL *bundle = NSBundle.mainBundle.bundleURL;
        NSURL *node = [bundle URLByAppendingPathComponent:@"Contents/Helpers/loom-node"];
        NSURL *entry = [NSBundle.mainBundle.resourceURL URLByAppendingPathComponent:@"Server/detection.mjs"];
        if (![NSFileManager.defaultManager isReadableFileAtPath:entry.path]) return 0;
        NSTask *task = [NSTask new];
        NSPipe *input = [NSPipe pipe];
        task.executableURL = node;
        task.arguments = @[entry.path];
        task.environment = @{@"PATH": @"/usr/bin:/bin", @"LANG": @"en_US.UTF-8"};
        task.qualityOfService = NSQualityOfServiceUtility;
        task.standardInput = input;
        task.standardError = NSFileHandle.fileHandleWithNullDevice;
        task.standardOutput = results = [NSPipe pipe];
        if (![task launchAndReturnError:nil]) { results = nil; return 0; }
        analysis = task;
        NSFileHandle *writer = input.fileHandleForWriting;
        BOOL ok = [writer writeData:[NSData dataWithBytes:bytes length:count] error:nil];
        [writer closeAndReturnError:nil];
        if (!ok) { loom_detection_cancel(); return 0; }
        return 1;
    }
}

int32_t loom_detection_read(uint8_t *out, size_t capacity) {
    @autoreleasepool {
        if (!analysis) return -1;
        if (analysis.running) return 0;
        int status = analysis.terminationStatus;
        NSData *payload = [results.fileHandleForReading readDataUpToLength:capacity error:nil];
        analysis = nil;
        results = nil;
        if (status != 0 || !payload.length || payload.length > INT32_MAX) return -1;
        memcpy(out, payload.bytes, payload.length);
        return (int32_t)payload.length;
    }
}
