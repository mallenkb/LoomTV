// mpv owns its video window and handles idle inhibition. Both platforms give it
// one private duplex descriptor, never a listening IPC endpoint or media argv.
#ifndef _WIN32
#define _GNU_SOURCE
#endif
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#ifdef _WIN32
#define WIN32_LEAN_AND_MEAN
#ifndef _WIN32_WINNT
#define _WIN32_WINNT 0x0602
#endif
#include <windows.h>
#include <bcrypt.h>
#include <wchar.h>
#else
#include <errno.h>
#include <fcntl.h>
#include <pthread.h>
#include <spawn.h>
#include <sys/socket.h>
#include <sys/wait.h>
#include <unistd.h>
#endif

static uint8_t input[65536];
static size_t used;
void loom_player_close(void);

// Only HTTPS is a stream. Absolute local files are checked separately by Blood.
uint64_t loom_player_url(const uint8_t *s, size_t n) {
    if (!s || n <= 8 || n > 8192) return 0;
    for (size_t i = 0; i < 5; i++) {
        if ((s[i] | 32) != "https"[i]) return 0;
    }
    if (memcmp(s + 5, "://", 3)) return 0;
    size_t end = 8;
    for (size_t i = 8; i < n; i++) {
        if (s[i] <= ' ' || s[i] == 127 || s[i] == '\\') return 0;
    }
    while (end < n && s[end] != '/' && s[end] != '?' && s[end] != '#') end++;
    if (end == 8) return 0;
    size_t i = 8;
    if (s[i] == '[') {
        i++;
        while (i < end && s[i] != ']') {
            unsigned c = s[i++] | 32;
            if (!(c >= 'a' && c <= 'f') && !(c >= '0' && c <= '9') && c != ':' && c != '.') return 0;
        }
        if (i == end || i == 9) return 0;
        i++;
    } else {
        while (i < end && s[i] != ':') {
            unsigned c = s[i++] | 32;
            if (!(c >= 'a' && c <= 'z') && !(c >= '0' && c <= '9') && c != '.' && c != '-') return 0;
        }
        if (i == 8) return 0;
    }
    if (i == end) return 1;
    if (s[i++] != ':' || i == end) return 0;
    unsigned port = 0;
    for (; i < end; i++) {
        if (s[i] < '0' || s[i] > '9') return 0;
        port = port * 10 + s[i] - '0';
        if (port > 65535) return 0;
    }
    return port != 0;
}

#ifdef _WIN32
static HANDLE channel = INVALID_HANDLE_VALUE;

static BOOL find_player(wchar_t *app, DWORD limit) {
    DWORD n = GetEnvironmentVariableW(L"LOOMTV_MPV_PATH", app, limit);
    if (n) return n < limit && ((n > 2 && app[1] == L':' && (app[2] == L'\\' || app[2] == L'/'))
                              || (n > 2 && app[0] == L'\\' && app[1] == L'\\'));
    wchar_t dirs[32768];
    n = GetEnvironmentVariableW(L"PATH", dirs, 32768);
    if (!n || n >= 32768) return FALSE;
    // Explicit search path avoids implicitly searching the current media folder.
    n = SearchPathW(dirs, L"mpv.exe", NULL, limit, app, NULL);
    return n && n < limit;
}

static uint64_t spawn_player(uint64_t network) {
    wchar_t app[32768];
    if (!find_player(app, 32768)) return 1;
    // The parent has already connected the only permitted client by the time
    // mpv starts. Its standard input must be opened for overlapped read/write.
    uint32_t random[4];
    if (BCryptGenRandom(NULL, (PUCHAR)random, sizeof random, BCRYPT_USE_SYSTEM_PREFERRED_RNG)) return 2;
    wchar_t name[96];
    swprintf(name, 96, L"\\\\.\\pipe\\loom-mpv-%08x%08x%08x%08x", random[0], random[1], random[2], random[3]);
    channel = CreateNamedPipeW(name, PIPE_ACCESS_DUPLEX | FILE_FLAG_FIRST_PIPE_INSTANCE,
        PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_NOWAIT | PIPE_REJECT_REMOTE_CLIENTS,
        1, sizeof input, sizeof input, 0, NULL);
    if (channel == INVALID_HANDLE_VALUE) return 2;
    SECURITY_ATTRIBUTES sa = {sizeof sa, NULL, TRUE};
    HANDLE peer = CreateFileW(name, GENERIC_READ | GENERIC_WRITE, 0, &sa, OPEN_EXISTING,
                              FILE_FLAG_OVERLAPPED, NULL);
    HANDLE sink = CreateFileW(L"NUL", GENERIC_WRITE, FILE_SHARE_READ | FILE_SHARE_WRITE,
                              &sa, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, NULL);
    ULONG client = 0;
    BOOL started = FALSE, initialized = FALSE;
    STARTUPINFOEXW si = {0};
    SIZE_T size = 0;
    if (peer == INVALID_HANDLE_VALUE || sink == INVALID_HANDLE_VALUE ||
        !GetNamedPipeClientProcessId(channel, &client) || client != GetCurrentProcessId()) goto done;
    si.StartupInfo.cb = sizeof si;
    si.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
    si.StartupInfo.hStdInput = peer;
    si.StartupInfo.hStdOutput = si.StartupInfo.hStdError = sink;
    InitializeProcThreadAttributeList(NULL, 1, 0, &size);
    si.lpAttributeList = HeapAlloc(GetProcessHeap(), 0, size);
    if (!si.lpAttributeList || !InitializeProcThreadAttributeList(si.lpAttributeList, 1, 0, &size)) goto done;
    initialized = TRUE;
    HANDLE allow[] = {peer, sink};
    if (!UpdateProcThreadAttribute(si.lpAttributeList, 0, PROC_THREAD_ATTRIBUTE_HANDLE_LIST,
                                    allow, sizeof allow, NULL, NULL)) goto done;
    wchar_t args[512] = L"mpv.exe --no-config --no-terminal --no-input-terminal --idle=once "
        L"--input-ipc-client=fd://0 --no-ytdl --no-load-scripts --stop-screensaver=yes --sub-auto=no "
        L"--force-media-title=LoomTV --title=LoomTV";
    if (network) wcscat(args, L" --no-access-references --no-autoload-files --tls-verify=yes --no-load-unsafe-playlists");
    PROCESS_INFORMATION process = {0};
    started = CreateProcessW(app, args, NULL, NULL, TRUE,
        EXTENDED_STARTUPINFO_PRESENT | CREATE_NO_WINDOW, NULL, NULL, &si.StartupInfo, &process);
    if (started) {
        CloseHandle(process.hThread);
        CloseHandle(process.hProcess);
    }
done:
    if (initialized) DeleteProcThreadAttributeList(si.lpAttributeList);
    if (si.lpAttributeList) HeapFree(GetProcessHeap(), 0, si.lpAttributeList);
    if (peer != INVALID_HANDLE_VALUE) CloseHandle(peer);
    if (sink != INVALID_HANDLE_VALUE) CloseHandle(sink);
    return started ? 0 : 2;
}

static int read_some(uint8_t *dst, size_t room) {
    DWORD available = 0, n = 0;
    if (!PeekNamedPipe(channel, NULL, 0, NULL, &available, NULL))
        return GetLastError() == ERROR_BROKEN_PIPE ? -1 : -2;
    if (!available) return 0;
    if (!ReadFile(channel, dst, (DWORD)room, &n, NULL))
        return GetLastError() == ERROR_NO_DATA ? 0 : -2;
    return (int)n;
}

static int send_all(const uint8_t *bytes, size_t n) {
    DWORD written = 0;
    return n <= sizeof input && WriteFile(channel, bytes, (DWORD)n, &written, NULL) && written == n;
}
#else
static int channel = -1;

static void *reap(void *arg) {
    pid_t pid = (pid_t)(intptr_t)arg;
    while (waitpid(pid, NULL, 0) < 0 && errno == EINTR) {}
    return NULL;
}

static uint64_t spawn_player(uint64_t network) {
    const char *app = getenv("LOOMTV_MPV_PATH");
    if (app && *app && *app != '/') return 1;
    if (!app || !*app) app = "mpv";
    int pair[2];
    if (socketpair(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0, pair)) return 2;
    channel = pair[0];
    char *args[] = {
        "mpv", "--no-config", "--no-terminal", "--no-input-terminal", "--idle=once",
        "--input-ipc-client=fd://0", "--no-ytdl", "--no-load-scripts", "--stop-screensaver=yes", "--sub-auto=no",
        "--force-media-title=LoomTV", "--title=LoomTV",
        network ? "--no-access-references" : NULL, "--no-autoload-files", "--tls-verify=yes",
        "--no-load-unsafe-playlists", NULL
    };
    posix_spawn_file_actions_t files;
    int error = posix_spawn_file_actions_init(&files);
    pid_t pid = 0;
    if (!error) {
        error = posix_spawn_file_actions_adddup2(&files, pair[1], STDIN_FILENO);
        if (!error) error = posix_spawn_file_actions_addopen(&files, STDOUT_FILENO, "/dev/null", O_WRONLY, 0);
        if (!error) error = posix_spawn_file_actions_adddup2(&files, STDOUT_FILENO, STDERR_FILENO);
#if defined(__GLIBC__) && defined(__GLIBC_PREREQ)
#if __GLIBC_PREREQ(2, 34)
        if (!error) error = posix_spawn_file_actions_addclosefrom_np(&files, 3);
#endif
#endif
        if (!error) error = posix_spawnp(&pid, app, &files, NULL, args, environ);
        posix_spawn_file_actions_destroy(&files);
    }
    close(pair[1]);
    if (error) return error == ENOENT ? 1 : 2;
    pthread_t thread;
    if (pthread_create(&thread, NULL, reap, (void *)(intptr_t)pid)) {
        loom_player_close();
        reap((void *)(intptr_t)pid);
        return 2;
    }
    pthread_detach(thread);
    return 0;
}

static int read_some(uint8_t *dst, size_t room) {
    ssize_t n;
    do { n = recv(channel, dst, room, MSG_DONTWAIT); } while (n < 0 && errno == EINTR);
    if (n < 0) return errno == EAGAIN || errno == EWOULDBLOCK ? 0 : -2;
    return n ? (int)n : -1;
}

static int send_all(const uint8_t *bytes, size_t n) {
    while (n) {
        ssize_t count = send(channel, bytes, n, MSG_NOSIGNAL | MSG_DONTWAIT);
        if (count < 0 && errno == EINTR) continue;
        if (count <= 0) return 0;
        bytes += count;
        n -= count;
    }
    return 1;
}
#endif

void loom_player_close(void) {
#ifdef _WIN32
    if (channel != INVALID_HANDLE_VALUE) CloseHandle(channel);
    channel = INVALID_HANDLE_VALUE;
#else
    if (channel >= 0) close(channel);
    channel = -1;
#endif
    used = 0;
}

uint64_t loom_player_open(uint64_t network) {
    if (network > 1) return 2; /* Embedded-only service callbacks. */
    loom_player_close();
    uint64_t result = spawn_player(network);
    if (result) loom_player_close();
    return result;
}

uint64_t loom_player_write(const uint8_t *bytes, size_t n) {
    if (send_all(bytes, n)) return 1;
    // Do not concatenate another command after an incomplete JSON frame.
    loom_player_close();
    return 0;
}

int64_t loom_player_read(uint8_t *out, size_t capacity) {
    for (;;) {
        uint8_t *end = memchr(input, '\n', used);
        if (end) {
            size_t count = end - input;
            if (count > capacity) return -2;
            memcpy(out, input, count);
            used -= count + 1;
            memmove(input, end + 1, used);
            if (count) return (int64_t)count;
            continue;
        }
        if (used == sizeof input) return -2;
        int n = read_some(input + used, sizeof input - used);
        if (n <= 0) return n;
        used += n;
    }
}

void loom_player_intervals(uint64_t back, uint64_t forward, uint64_t rewind) {
    // External mpv owns system media keys on these platforms.
    (void)back; (void)forward; (void)rewind;
}

void loom_player_publish(uint64_t paused, uint64_t position, uint64_t duration, uint64_t percent) {
    // mpv owns the system session on these platforms. Do not export duplicate metadata.
    (void)paused; (void)position; (void)duration; (void)percent;
}

// External mpv owns its own input. Blood actions reset the counter directly.
// The external player has no composited controls layer.
void loom_player_tray_blur(uint64_t width, uint64_t radius) { (void)width; (void)radius; }
uint64_t loom_player_viewer_input(void) { return 0; }

uint64_t loom_player_idle_ms(uint64_t hold) {
    // The external mpv window manages its own control visibility.
    (void)hold;
    return 0;
}

uint64_t loom_player_fullscreen(void) {
    // External mpv handles its own fullscreen state and Escape shortcut.
    return 0;
}

uint64_t loom_player_nearby_click(void) { return 0; }
