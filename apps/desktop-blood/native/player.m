// macOS process and private, bidirectional IPC transport. Only the UI thread calls this bridge.
#import <Foundation/Foundation.h>
#include <errno.h>
#include <fcntl.h>
#include <string.h>
#include <sys/socket.h>
#include <unistd.h>

static NSTask *child;
static int channel = -1;
static char input[65536];
static size_t used;

void loom_player_close(void) {
    // Closing the private client tells mpv to quit, including on parent exit.
    if (channel >= 0) close(channel);
    channel = -1;
    child = nil;
    used = 0;
}

static NSString *mpvPath(void) {
    NSString *override = NSProcessInfo.processInfo.environment[@"LOOMTV_MPV_PATH"];
    NSArray *paths = override.length ? @[override] : @[
        [(NSBundle.mainBundle.resourcePath ?: @"") stringByAppendingPathComponent:@"mpv/bin/mpv"],
        @"/opt/homebrew/bin/mpv", @"/usr/local/bin/mpv", @"/Applications/mpv.app/Contents/MacOS/mpv"
    ];
    for (NSString *path in paths) {
        if (path.isAbsolutePath && [NSFileManager.defaultManager isExecutableFileAtPath:path]) return path;
    }
    return nil;
}

uint64_t loom_player_open(void) {
    loom_player_close();
    NSString *path = mpvPath();
    if (!path) return 1;
    int pair[2];
    if (socketpair(AF_UNIX, SOCK_STREAM, 0, pair)) return 2;
    channel = pair[0];
    NSFileHandle *peer = [[NSFileHandle alloc] initWithFileDescriptor:pair[1] closeOnDealloc:YES];
    int enabled = 1;
    if (fcntl(channel, F_SETFD, FD_CLOEXEC) == -1 ||
        setsockopt(channel, SOL_SOCKET, SO_NOSIGPIPE, &enabled, sizeof enabled)) {
        loom_player_close();
        return 2;
    }
    child = [NSTask new];
    child.executableURL = [NSURL fileURLWithPath:path];
    child.standardInput = peer;
    child.standardOutput = child.standardError = NSFileHandle.fileHandleWithNullDevice;
    child.arguments = @[@"--no-config", @"--no-terminal", @"--no-input-terminal",
                        @"--no-ytdl", @"--no-load-scripts", @"--idle=once",
                        @"--input-ipc-client=fd://0", @"--title=LoomTV"];
    BOOL started = [child launchAndReturnError:NULL];
    [peer closeFile];
    if (!started) {
        loom_player_close();
        return 2;
    }
    return 0;
}

uint64_t loom_player_write(const uint8_t *bytes, size_t count) {
    if (channel < 0) return 0;
    if (send(channel, bytes, count, MSG_DONTWAIT) == (ssize_t)count) return 1;
    // Do not allow a truncated frame to run into the following command.
    loom_player_close();
    return 0;
}

// A complete line, zero while waiting, -1 on EOF, -2 on transport failure.
int64_t loom_player_read(uint8_t *out, size_t capacity) {
    if (channel < 0) return -2;
    for (;;) {
        char *end = memchr(input, '\n', used);
        if (end) {
            size_t len = end - input;
            if (len > capacity) return -2;
            memcpy(out, input, len);
            used -= len + 1;
            memmove(input, end + 1, used);
            if (len) return (int64_t)len;
            continue;
        }
        if (used == sizeof input) return -2;
        ssize_t n = recv(channel, input + used, sizeof input - used, MSG_DONTWAIT);
        if (!n) return -1;
        if (n < 0) {
            if (errno == EINTR) continue;
            if (errno == EAGAIN || errno == EWOULDBLOCK) return 0;
            return -2;
        }
        used += n;
    }
}
