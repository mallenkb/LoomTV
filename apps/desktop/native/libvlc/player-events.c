// Compiled against the same LibVLC 3 headers as the bundled runtime.
// Callbacks run on VLC threads. Never call JS or VLC from those threads.
#include <stdatomic.h>
#include <stdlib.h>
#include <vlc/libvlc.h>
#include <vlc/libvlc_media.h>
#include <vlc/libvlc_renderer_discoverer.h>
#include <vlc/libvlc_media_player.h>
#include <vlc/libvlc_events.h>

enum { TRACKS = 1, LENGTH = 2, BUFFERING = 4 };
typedef struct {
    libvlc_event_manager_t *manager;
    atomic_uint flags;
} loom_events;

static const libvlc_event_type_t types[] = {
    libvlc_MediaPlayerESAdded, libvlc_MediaPlayerESDeleted,
    libvlc_MediaPlayerESSelected, libvlc_MediaPlayerLengthChanged,
    libvlc_MediaPlayerBuffering
};

static void changed(const libvlc_event_t *event, void *data)
{
    loom_events *events = data;
    if (event->type == libvlc_MediaPlayerBuffering) {
        if (event->u.media_player_buffering.new_cache >= 100.f)
            atomic_fetch_and(&events->flags, ~BUFFERING);
        else
            atomic_fetch_or(&events->flags, BUFFERING);
    } else {
        atomic_fetch_or(&events->flags, event->type == libvlc_MediaPlayerLengthChanged ? LENGTH : TRACKS);
    }
}

loom_events *loom_events_open(libvlc_media_player_t *player)
{
    loom_events *events = calloc(1, sizeof(*events));
    if (!events) return NULL;
    atomic_init(&events->flags, 0);
    events->manager = libvlc_media_player_event_manager(player);
    for (size_t i = 0; i < sizeof(types)/sizeof(types[0]); ++i) {
        if (libvlc_event_attach(events->manager, types[i], changed, events) != 0) {
            while (i) libvlc_event_detach(events->manager, types[--i], changed, events);
            free(events);
            return NULL;
        }
    }
    return events;
}

unsigned loom_events_read(loom_events *events)
{
    // Only the buffering bit is level-triggered.
    return atomic_fetch_and(&events->flags, BUFFERING);
}

void loom_events_close(loom_events *events)
{
    for (size_t i = 0; i < sizeof(types)/sizeof(types[0]); ++i)
        libvlc_event_detach(events->manager, types[i], changed, events);
    free(events);
}
