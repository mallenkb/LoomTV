// Standalone synthetic read/seek test. No engine, application or service starts.
#import <Foundation/Foundation.h>
#include <dlfcn.h>
#include <fcntl.h>
#include <assert.h>
typedef struct mpv_handle mpv_handle;
@interface LMEngine : NSObject {
@public void *library;
@public mpv_handle *player;
}
@end
#import "../native/player-service.h"

int main(void) {
    @autoreleasepool {
        NSString *fileID = @"loomservice://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/7/8";
        NSDictionary *selection = serviceSelection(fileID);
        assert([selection[@"number"] integerValue] == 7 && [selection[@"size"] integerValue] == 8);
        assert(!serviceSelection([fileID stringByAppendingString:@"?url=file:///tmp/other"]));
        assert(!serviceSelection([fileID stringByReplacingOccurrencesOfString:@"/7/" withString:@"/70000/"]));
        assert(!serviceSelection(@"https://example.invalid/"));
        LoomStreamInfo info = {0};
        assert(serviceOpen((__bridge void *)selection, "loomservice://other", &info) < 0);
        LoomServiceFile *file = [LoomServiceFile new];
        file->size = 8;
        NSPipe *requests = [NSPipe pipe], *response = [NSPipe pipe];
        file->reader = response.fileHandleForReading;
        file->writer = requests.fileHandleForWriting;
        [response.fileHandleForWriting writeData:[@"abcdefgh" dataUsingEncoding:NSUTF8StringEncoding]];
        void *cookie = (__bridge_retained void *)file;
        char bytes[4];
        assert(serviceSize(cookie) == 8);
        assert(serviceRead(cookie, bytes, 4) == 4 && !memcmp(bytes, "abcd", 4));
        assert(serviceSeek(cookie, 6) == 6);
        assert(serviceRead(cookie, bytes, 4) == 2 && !memcmp(bytes, "gh", 2));
        assert(serviceRead(cookie, bytes, 4) == 0);
        assert(serviceSeek(cookie, 9) < 0 && serviceSeek(cookie, -1) < 0);
        assert(serviceSeek(cookie, 2) == 2);
        assert(serviceRead(cookie, bytes, 2) == 2 && !memcmp(bytes, "cd", 2));
        serviceClose(cookie);
        NSData *data = [requests.fileHandleForReading readDataToEndOfFile];
        NSDictionary *request = [NSJSONSerialization JSONObjectWithData:data options:0 error:NULL];
        assert([request[@"offset"] integerValue] == 0 && [request[@"length"] integerValue] == 8);
    }
    return 0;
}
