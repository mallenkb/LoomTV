// Compile the same renderer as Electron. This private entry point registers a
// seekable stream without changing the distributed bridge ABI.
#import "../../desktop/native/libmpv/render-bridge/bridge.m"
#include "local_player_mpv_stream_cb.h"

typedef struct {
    void *input;
    int (*open)(void *, void **, uint64_t *);
    ssize_t (*read)(void *, unsigned char *, size_t);
    int (*seek)(void *, uint64_t);
    void (*close)(void *);
} LMByteStream;

typedef struct {
    const LMByteStream *stream;
    void *reader;
    uint64_t size;
} LMStreamReader;

static int64_t gpuiRead(void *opaque, char *buffer, uint64_t count) {
    LMStreamReader *reader = opaque;
    if (count > SSIZE_MAX) return -1;
    return reader->stream->read(reader->reader, (unsigned char *)buffer, (size_t)count);
}

static int64_t gpuiSeek(void *opaque, int64_t position) {
    LMStreamReader *reader = opaque;
    return position >= 0 && reader->stream->seek(reader->reader, (uint64_t)position) == 0
        ? position : MPV_ERROR_GENERIC;
}

static int64_t gpuiSize(void *opaque) {
    return (int64_t)((LMStreamReader *)opaque)->size;
}

static void gpuiClose(void *opaque) {
    LMStreamReader *reader = opaque;
    reader->stream->close(reader->reader);
    free(reader);
}

static int gpuiOpen(void *opaque, char *uri, mpv_stream_cb_info *info) {
    if (!uri || strcmp(uri, "loom-media://current") != 0) return MPV_ERROR_LOADING_FAILED;
    const LMByteStream *stream = opaque;
    LMStreamReader *reader = calloc(1, sizeof(*reader));
    if (!reader) return MPV_ERROR_NOMEM;
    reader->stream = stream;
    if (stream->open(stream->input, &reader->reader, &reader->size) != 0) {
        free(reader);
        return MPV_ERROR_LOADING_FAILED;
    }
    if (reader->size > INT64_MAX) { gpuiClose(reader); return MPV_ERROR_LOADING_FAILED; }
    *info = (mpv_stream_cb_info){ .cookie = reader, .read_fn = gpuiRead, .seek_fn = gpuiSeek,
        .size_fn = gpuiSize, .close_fn = gpuiClose };
    return 0;
}

int loom_gpui_mpv_stream(void *opaque, LMByteStream *stream) {
    LMEngine *engine = (__bridge LMEngine *)opaque;
    int (*add)(mpv_handle *, const char *, void *, mpv_stream_cb_open_ro_fn) =
        dlsym(engine->library, "mpv_stream_cb_add_ro");
    return add ? add(engine->player, "loom-media", stream, gpuiOpen) : MPV_ERROR_UNSUPPORTED;
}

bool loom_gpui_macos_at_least(int major, int minor, int patch) {
    return [NSProcessInfo.processInfo isOperatingSystemAtLeastVersion:(NSOperatingSystemVersion){major, minor, patch}];
}

void loom_gpui_mpv_observe_chapters(void *opaque) {
    LMEngine *engine = (__bridge LMEngine *)opaque;
    engine->api.mpv_observe_property(engine->player, 1000, "chapter-list", MPV_FORMAT_NODE);
}
