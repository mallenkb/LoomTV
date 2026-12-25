// Local platform adapter for Windows and Linux. One child owns dialogs and
// transfers. All arguments travel in length-prefixed pipes, never a shell.
// Blood calls the adapter serially from its main loop.
#ifndef _WIN32
#define _GNU_SOURCE
#endif
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <limits.h>
#include <time.h>
#ifdef _WIN32
#define WIN32_LEAN_AND_MEAN
#ifndef _WIN32_WINNT
#define _WIN32_WINNT 0x0602
#endif
#include <windows.h>
#include <wchar.h>
static HANDLE to_host, from_host, child;
#else
#include <unistd.h>
#include <dlfcn.h>
#include <fcntl.h>
#include <spawn.h>
#include <sys/socket.h>
#include <sys/wait.h>
#include <errno.h>
static int stream = -1;
static pid_t child;
#endif
static int connected, failed;

static void disconnect_host(void) {
    if (!connected) return;
    connected = 0;
#ifdef _WIN32
    // Closing stdin gives the helper and its PyInstaller parent a normal EOF.
    CloseHandle(to_host);
    CloseHandle(from_host);
    WaitForSingleObject(child, 500);
    CloseHandle(child);
    to_host = from_host = child = NULL;
#else
    shutdown(stream, SHUT_RDWR);
    close(stream);
    stream = -1;
    // Bound shutdown even if a transfer or dialog has yet to return.
    for (int i = 0; i < 50; ++i) {
        pid_t result = waitpid(child, NULL, WNOHANG);
        if (result == child || (result < 0 && errno != EINTR)) break;
        usleep(10000);
    }
    child = 0;
#endif
}

#ifdef _WIN32
static int start_host(void) {
    wchar_t path[32768], command[32768], dir[32768];
    DWORD n = GetModuleFileNameW(NULL, path, 32768);
    if (!n || n >= 32768) return 0;
    wchar_t *leaf = wcsrchr(path, L'\\');
    if (!leaf || (size_t)(leaf - path) + 18 >= 32768) return 0;
    size_t folder_length = (size_t)(leaf - path) + 1;
    memcpy(dir, path, folder_length * sizeof *path);
    dir[folder_length] = 0;
    wcscpy(leaf, L"\\loom-host.exe");
    if (swprintf(command, 32768, L"\"%ls\"", path) < 0) return 0;

    SECURITY_ATTRIBUTES sa = {sizeof sa, NULL, TRUE};
    HANDLE input = NULL, output = NULL, log = INVALID_HANDLE_VALUE;
    STARTUPINFOEXW si = {0};
    SIZE_T size = 0;
    BOOL initialized = FALSE, ok = FALSE;
    PROCESS_INFORMATION pi = {0};
    if (!CreatePipe(&input, &to_host, &sa, 0) ||
        !CreatePipe(&from_host, &output, &sa, 0) ||
        !SetHandleInformation(to_host, HANDLE_FLAG_INHERIT, 0) ||
        !SetHandleInformation(from_host, HANDLE_FLAG_INHERIT, 0)) goto done;
    log = CreateFileW(L"NUL", GENERIC_WRITE, FILE_SHARE_READ | FILE_SHARE_WRITE,
                      &sa, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, NULL);
    if (log == INVALID_HANDLE_VALUE) goto done;
    si.StartupInfo.cb = sizeof si;
    si.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
    si.StartupInfo.hStdInput = input;
    si.StartupInfo.hStdOutput = output;
    si.StartupInfo.hStdError = log;
    InitializeProcThreadAttributeList(NULL, 1, 0, &size);
    si.lpAttributeList = HeapAlloc(GetProcessHeap(), 0, size);
    if (!si.lpAttributeList || !InitializeProcThreadAttributeList(si.lpAttributeList, 1, 0, &size)) goto done;
    initialized = TRUE;
    HANDLE allow[] = {input, output, log};
    if (!UpdateProcThreadAttribute(si.lpAttributeList, 0, PROC_THREAD_ATTRIBUTE_HANDLE_LIST,
                                    allow, sizeof allow, NULL, NULL)) goto done;
    // Quote the absolute path as argv[0] and use the sibling directory as cwd.
    ok = CreateProcessW(path, command, NULL, NULL, TRUE,
                        EXTENDED_STARTUPINFO_PRESENT | CREATE_NO_WINDOW, NULL, dir, &si.StartupInfo, &pi);
    if (ok) {
        CloseHandle(pi.hThread);
        child = pi.hProcess;
    }
done:
    if (initialized) DeleteProcThreadAttributeList(si.lpAttributeList);
    if (si.lpAttributeList) HeapFree(GetProcessHeap(), 0, si.lpAttributeList);
    if (input) CloseHandle(input);
    if (output) CloseHandle(output);
    if (log != INVALID_HANDLE_VALUE) CloseHandle(log);
    if (!ok) {
        if (to_host) CloseHandle(to_host);
        if (from_host) CloseHandle(from_host);
        to_host = from_host = NULL;
    }
    return ok;
}
#else
static int start_host(void) {
    char path[PATH_MAX];
    ssize_t n = readlink("/proc/self/exe", path, sizeof path);
    if (n <= 0 || (size_t)n >= sizeof path) return 0;
    path[n] = 0;
    char *leaf = strrchr(path, '/');
    if (!leaf || (size_t)(leaf - path) + sizeof "/loom-host" > sizeof path) return 0;
    strcpy(leaf, "/loom-host");
    int fd[2];
    if (socketpair(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0, fd)) return 0;
    posix_spawn_file_actions_t actions;
    int err = posix_spawn_file_actions_init(&actions);
    if (!err) {
        char *argv[] = {path, NULL};
        err = posix_spawn_file_actions_adddup2(&actions, fd[1], STDIN_FILENO);
        if (!err) err = posix_spawn_file_actions_adddup2(&actions, fd[1], STDOUT_FILENO);
        if (!err) err = posix_spawn_file_actions_addopen(&actions, STDERR_FILENO, "/dev/null", O_WRONLY, 0);
#if defined(__GLIBC__) && defined(__GLIBC_PREREQ)
#if __GLIBC_PREREQ(2, 34)
        if (!err) err = posix_spawn_file_actions_addclosefrom_np(&actions, 3);
#endif
#endif
        if (!err) err = posix_spawn(&child, path, &actions, NULL, argv, environ);
        posix_spawn_file_actions_destroy(&actions);
    }
    close(fd[1]);
    if (err) {
        close(fd[0]);
        return 0;
    }
    stream = fd[0];
    return 1;
}
#endif

static int connect_host(void) {
    if (failed) return 0;
    if (connected) return 1;
    if (!start_host()) {
        failed = 1;
        return 0;
    }
    connected = 1;
    if (atexit(disconnect_host)) {
        disconnect_host();
        failed = 1;
        return 0;
    }
    return 1;
}

// Reads and writes may be shorter than requested, including on Windows.
static int send_bytes(const void *src, size_t count) {
    const uint8_t *p = src;
    while (count) {
#ifdef _WIN32
        DWORD n = 0;
        if (!WriteFile(to_host, p, (DWORD)count, &n, NULL) || !n) return 0;
#else
        ssize_t n = send(stream, p, count, MSG_NOSIGNAL);
        if (n < 0 && errno == EINTR) continue;
        if (n <= 0) return 0;
#endif
        p += n;
        count -= n;
    }
    return 1;
}

static int read_bytes(void *dest, size_t count) {
    uint8_t *p = dest;
    while (count) {
#ifdef _WIN32
        DWORD n = 0;
        if (!ReadFile(from_host, p, (DWORD)count, &n, NULL) || !n) return 0;
#else
        ssize_t n = recv(stream, p, count, 0);
        if (n < 0 && errno == EINTR) continue;
        if (n <= 0) return 0;
#endif
        p += n;
        count -= n;
    }
    return 1;
}

// Targets are little-endian. The response is (status, payload length, bytes).
static int64_t rpc(uint32_t op, uint32_t mode, const void *a, size_t n, const void *b,
                   size_t m, void *dest, size_t cap) {
    if (n > 16777216 || m > 16777216 || !connect_host()) return -1;
    uint32_t hdr[4] = {op, mode, (uint32_t)n, (uint32_t)m};
    int64_t status;
    uint32_t count;
    if (!send_bytes(hdr, sizeof hdr) || !send_bytes(a, n) || !send_bytes(b, m) ||
        !read_bytes(&status, sizeof status) || !read_bytes(&count, sizeof count) || count > (op == 34 ? 67108864u : 4194304u)) goto lost;
    if (count > cap) {
        uint8_t discard[4096];
        while (count) {
            uint32_t chunk = count > sizeof discard ? sizeof discard : count;
            if (!read_bytes(discard, chunk)) goto lost;
            count -= chunk;
        }
        return -1;
    }
    if (!read_bytes(dest, count)) goto lost;
    return count ? (int64_t)count : status;
lost:
    // Never replay an ambiguous write after a broken response.
    failed = 1;
    disconnect_host();
    return -1;
}
static uint64_t safe(int64_t n){return n>0 ? (uint64_t)n:0;}
#define LOOM_INPUT const uint8_t *a,size_t n
#define LOOM_OUT uint8_t *dst,size_t cap
#define SIMPLE(op,mode) rpc(op,mode,NULL,0,NULL,0,NULL,0)
uint64_t loom_choose_path(uint64_t mode,LOOM_OUT){return safe(rpc(1,mode,NULL,0,NULL,0,dst,cap));}
// Use the Blood text renderer on hosts without the macOS display face.
uint64_t loom_heading(uint64_t rgb, LOOM_INPUT, LOOM_OUT) {
    (void)rgb; (void)a; (void)n; (void)dst; (void)cap;
    return 0;
}
#include "../native/artwork.h"
uint64_t loom_artwork(uint64_t mode, LOOM_INPUT, LOOM_OUT) {
    uint64_t request = mode, ratio, viewport;
    if (!loom_art_request(request, &mode, &ratio, &viewport)) return 0;
    if (cap != loom_art_sizes[mode].width * loom_art_sizes[mode].height * 4) return 0;
    if (rpc(2,request & 0xffffffu,a,n,NULL,0,dst,cap) != (int64_t)cap) return 0;
    if (mode == 2 || mode == 4) loom_shade_backdrop(dst, mode == 4, ratio, viewport);
    return 1;
}
uint64_t loom_settings_key(uint64_t mode,LOOM_INPUT){return safe(rpc(39,(uint32_t)mode,a,n,NULL,0,NULL,0));}
uint64_t loom_settings_prompt(uint64_t mode,LOOM_INPUT,LOOM_OUT){return safe(rpc(3,mode,a,n,NULL,0,dst,cap));}
uint64_t loom_settings_confirm(LOOM_INPUT,const uint8_t *b,size_t m){return rpc(4,0,a,n,b,m,NULL,0)==1;}
uint64_t loom_settings_pin(uint64_t mode){return SIMPLE(5,mode)==1;}
int64_t loom_metadata_present(uint64_t mode,LOOM_INPUT,const uint8_t *b,size_t m,LOOM_OUT){return rpc(6,mode,a,n,b,m,dst,cap);}
int32_t loom_metadata_watch(LOOM_INPUT){return (int32_t)rpc(7,0,a,n,NULL,0,NULL,0);}
int32_t loom_metadata_changed(void){return SIMPLE(8,0)==1;}
void loom_metadata_stop(void){if(connected)SIMPLE(9,0);}
uint64_t loom_media_clock(uint64_t seconds, LOOM_OUT) {
    time_t instant = (time_t)seconds;
    if (instant < 0 || (uint64_t)instant != seconds) return 0;
    struct tm local;
#ifdef _WIN32
    if (localtime_s(&local, &instant)) return 0;
    SYSTEMTIME time = { .wHour = (WORD)local.tm_hour, .wMinute = (WORD)local.tm_min };
    WCHAR text[48];
    int n = GetTimeFormatEx(LOCALE_NAME_USER_DEFAULT, TIME_NOSECONDS, &time, NULL, text, 48);
    if (n <= 1 || cap > INT_MAX) return 0;
    return WideCharToMultiByte(CP_UTF8, 0, text, n - 1, (char *)dst, (int)cap, NULL, NULL);
#else
    if (!localtime_r(&instant, &local)) return 0;
    return strftime((char *)dst, cap, "%H:%M", &local);
#endif
}

uint64_t loom_media_input(uint64_t mode,LOOM_OUT){return safe(rpc(10,mode,NULL,0,NULL,0,dst,cap));}
uint64_t loom_media_local(LOOM_INPUT,LOOM_OUT){return safe(rpc(11,0,a,n,NULL,0,dst,cap));}
int64_t loom_media_start(LOOM_INPUT,uint64_t download){return rpc(12,download,a,n,NULL,0,NULL,0);}
int64_t loom_media_poll(uint64_t download){return SIMPLE(13,download);}
uint64_t loom_media_take(uint64_t download,LOOM_OUT){return safe(rpc(14,download,NULL,0,NULL,0,dst,cap));}
void loom_media_cancel(uint64_t download){SIMPLE(15,download);}
void loom_media_shutdown(void){if(connected)SIMPLE(16,0);}
void loom_media_show(LOOM_INPUT,uint64_t reveal){rpc(17,reveal,a,n,NULL,0,NULL,0);}
int64_t loom_media_vault_read(LOOM_OUT){return rpc(60,0,NULL,0,NULL,0,dst,cap);}
int32_t loom_media_vault_write(LOOM_INPUT){return rpc(61,0,a,n,NULL,0,NULL,0)==1;}
uint64_t loom_media_picture(LOOM_INPUT,uint64_t width,uint64_t fill,LOOM_OUT){return width&&width<=4096&&cap/4/width<=4096&&rpc(63,(uint32_t)(width<<14|(cap/4/width)<<1|(fill&1)),a,n,NULL,0,dst,cap)==(int64_t)cap;}
uint64_t loom_media_random(LOOM_OUT){return rpc(64,(uint32_t)cap,NULL,0,NULL,0,dst,cap)==(int64_t)cap;}
int32_t loom_detection_start(LOOM_INPUT){return rpc(18,0,a,n,NULL,0,NULL,0)==1;}
int32_t loom_detection_read(LOOM_OUT){return (int32_t)rpc(19,0,NULL,0,NULL,0,dst,cap);}
void loom_detection_cancel(void){if(connected)SIMPLE(20,0);}
int32_t loom_server_prompt(LOOM_OUT,uint64_t *length){
    int64_t r=rpc(21,0,NULL,0,NULL,0,dst,cap);
    *length=safe(r);return r>0?2:(int32_t)r;
}
int32_t loom_open_server(LOOM_INPUT){return (int32_t)rpc(22,0,a,n,NULL,0,NULL,0);}
int32_t loom_server_poll(void){int64_t state=SIMPLE(23,0);return state<0?5:(int32_t)state;}
void loom_server_control(int32_t cmd){SIMPLE(24,cmd);}
void loom_server_folder(LOOM_INPUT){rpc(25,0,a,n,NULL,0,NULL,0);}
uint64_t loom_server_root(LOOM_OUT){return safe(rpc(26,0,NULL,0,NULL,0,dst,cap));}
int32_t loom_server_sync(int32_t op,LOOM_INPUT){return (int32_t)rpc(27,op,a,n,NULL,0,NULL,0);}
uint64_t loom_server_snapshot(LOOM_OUT){return safe(rpc(28,(uint32_t)cap,NULL,0,NULL,0,dst,cap));}
uint64_t loom_server_epoch(void){return safe(SIMPLE(29,0));}
void loom_server_shutdown(void){if(connected)SIMPLE(30,0);}
void loom_settings_updates(void){SIMPLE(31,0);}
int32_t loom_worker_start(uint64_t slot,LOOM_INPUT,const uint8_t *b,size_t m){return rpc(32,(uint32_t)slot,a,n,b,m,NULL,0)==1;}
int64_t loom_worker_size(uint64_t slot){return SIMPLE(33,(uint32_t)slot);}
int64_t loom_worker_take(uint64_t slot,LOOM_OUT){return rpc(34,(uint32_t)slot,NULL,0,NULL,0,dst,cap);}
void loom_worker_wait(uint64_t slot){if(connected)SIMPLE(38,(uint32_t)slot);}
void loom_worker_cancel(uint64_t slot){if(connected)SIMPLE(35,(uint32_t)slot);}
void loom_worker_open(LOOM_INPUT){rpc(36,0,a,n,NULL,0,NULL,0);}

uint64_t loom_worker_now(void) { return (uint64_t)time(NULL); }

uint64_t loom_monotonic_ms(void) {
#ifdef _WIN32
    return GetTickCount64();
#else
    struct timespec t;
    if (clock_gettime(CLOCK_MONOTONIC, &t) != 0) return 0;
    return (uint64_t)t.tv_sec * 1000 + t.tv_nsec / 1000000;
#endif
}

#ifndef _WIN32
// Blood can run without GNOME or GTK. Resolve GSettings only if present,
// and check the schema before reading it (absence is fatal to g_settings_new).
static void *motion_settings;
static int (*animations_enabled)(void *, const char *);
static void (*motion_unref)(void *);

static void release_motion_settings(void) {
    if (motion_settings) motion_unref(motion_settings);
    motion_settings = NULL;
}

static void init_motion_settings(void) {
    void *gio = dlopen("libgio-2.0.so.0", RTLD_LAZY | RTLD_LOCAL);
    if (!gio) return;
    void *(*defaults)(void) = dlsym(gio, "g_settings_schema_source_get_default");
    void *(*lookup)(void *, const char *, int) = dlsym(gio, "g_settings_schema_source_lookup");
    int (*has_key)(void *, const char *) = dlsym(gio, "g_settings_schema_has_key");
    void (*release)(void *) = dlsym(gio, "g_settings_schema_unref");
    void *(*create)(void *, void *, const char *) = dlsym(gio, "g_settings_new_full");
    animations_enabled = dlsym(gio, "g_settings_get_boolean");
    motion_unref = dlsym(gio, "g_object_unref");
    if (!defaults || !lookup || !has_key || !release || !create || !animations_enabled || !motion_unref) return;
    void *source = defaults();
    if (!source) return;
    void *schema = lookup(source, "org.gnome.desktop.interface", 1);
    if (!schema) return;
    if (has_key(schema, "enable-animations")) {
        motion_settings = create(schema, NULL, NULL);
        if (motion_settings) atexit(release_motion_settings);
    }
    release(schema);
}
#endif

uint64_t loom_settings_reduced_motion(void) {
#ifdef _WIN32
    BOOL motion = FALSE;
    return !SystemParametersInfoW(SPI_GETCLIENTAREAANIMATION, 0, &motion, 0) || !motion;
#else
    const char *pref = getenv("GTK_ANIMATIONS");
    if (pref && (!strcmp(pref, "0") || !strcmp(pref, "false"))) return 1;
    static int checked;
    if (!checked) {
        checked = 1;
        init_motion_settings();
    }
    return motion_settings && !animations_enabled(motion_settings, "enable-animations");
#endif
}
uint64_t loom_hero_time(void) { return loom_monotonic_ms(); }

// Portable builds use the RGB controls in the Blood subtitle tray.
uint64_t loom_player_subtitle_picker(uint64_t field, uint64_t rgb) {
    (void)field; (void)rgb;
    return 0;
}
void loom_player_subtitle_picker_close(void) {}
