#import <Foundation/Foundation.h>
#import <MediaPlayer/MediaPlayer.h>
#include <stdbool.h>
#include <stdint.h>

// The target handlers may run outside AppKit. Synchronize their access to
// the Rust sender with close; closing a player removes only our targets.
typedef void (*LMRemoteCall)(void *, int32_t, int64_t);
typedef void (*LMRemoteRelease)(void *);
@interface LMNowPlaying : NSObject {
@public void *sender;
@public LMRemoteCall send;
@public LMRemoteRelease releaseSender;
@public BOOL active;
@public NSMutableArray<NSArray *> *registrations;
@public NSString *title;
@public NSArray<NSNumber *> *backIntervals;
@public NSArray<NSNumber *> *forwardIntervals;
}
@end
@implementation LMNowPlaying
- (void)dealloc { if (sender) releaseSender(sender); }
@end

static void registerRemote(LMNowPlaying *session, MPRemoteCommand *command, int32_t action) {
    id target = [command addTargetWithHandler:^MPRemoteCommandHandlerStatus(MPRemoteCommandEvent *event) {
        @synchronized (session) {
            if (!session->active) return MPRemoteCommandHandlerStatusNoActionableNowPlayingItem;
            int64_t value = 0;
            if ([event isKindOfClass:MPChangePlaybackPositionCommandEvent.class]) {
                value = (int64_t)(((MPChangePlaybackPositionCommandEvent *)event).positionTime * 1000);
            } else if ([event isKindOfClass:MPSkipIntervalCommandEvent.class]) {
                value = (int64_t)(((MPSkipIntervalCommandEvent *)event).interval * 1000);
            }
            session->send(session->sender, action, value);
        }
        return MPRemoteCommandHandlerStatusSuccess;
    }];
    if (target) {
        [session->registrations addObject:@[command, target, @(command.enabled)]];
        command.enabled = YES;
    }
}

void *loom_gpui_now_playing_create(const char *name, void *sender, LMRemoteCall callback, LMRemoteRelease releaseSender) {
    @autoreleasepool {
        LMNowPlaying *session = [LMNowPlaying new];
        session->sender = sender;
        session->send = callback;
        session->releaseSender = releaseSender;
        session->title = [NSString stringWithUTF8String:name] ?: @"Loom";
        session->registrations = [NSMutableArray new];
        session->active = YES;
        MPRemoteCommandCenter *commands = MPRemoteCommandCenter.sharedCommandCenter;
        registerRemote(session, commands.togglePlayPauseCommand, 0);
        registerRemote(session, commands.playCommand, 1);
        registerRemote(session, commands.pauseCommand, 2);
        registerRemote(session, commands.changePlaybackPositionCommand, 3);
        registerRemote(session, commands.skipBackwardCommand, 4);
        registerRemote(session, commands.skipForwardCommand, 5);
        registerRemote(session, commands.previousTrackCommand, 6);
        registerRemote(session, commands.nextTrackCommand, 7);
        session->backIntervals = [commands.skipBackwardCommand.preferredIntervals copy];
        session->forwardIntervals = [commands.skipForwardCommand.preferredIntervals copy];
        commands.skipBackwardCommand.preferredIntervals = @[@10];
        commands.skipForwardCommand.preferredIntervals = @[@10];
        return (__bridge_retained void *)session;
    }
}

void loom_gpui_now_playing_update(void *opaque, double position, double duration, double speed, bool paused, bool seekable, bool previous, bool next) {
    @autoreleasepool {
        LMNowPlaying *session = (__bridge LMNowPlaying *)opaque;
        MPNowPlayingInfoCenter *center = MPNowPlayingInfoCenter.defaultCenter;
        NSMutableDictionary *info = [@{
            MPMediaItemPropertyTitle: session->title,
            MPNowPlayingInfoPropertyElapsedPlaybackTime: @(position),
            MPNowPlayingInfoPropertyPlaybackRate: @(paused ? 0. : speed),
        } mutableCopy];
        if (duration > 0) info[MPMediaItemPropertyPlaybackDuration] = @(duration);
        center.nowPlayingInfo = info;
        center.playbackState = paused ? MPNowPlayingPlaybackStatePaused : MPNowPlayingPlaybackStatePlaying;
        MPRemoteCommandCenter *commands = MPRemoteCommandCenter.sharedCommandCenter;
        commands.previousTrackCommand.enabled = previous;
        commands.nextTrackCommand.enabled = next;
        commands.changePlaybackPositionCommand.enabled = seekable;
        commands.skipBackwardCommand.enabled = seekable;
        commands.skipForwardCommand.enabled = seekable;
    }
}

void loom_gpui_now_playing_close(void *opaque) {
    @autoreleasepool {
        LMNowPlaying *session = (__bridge_transfer LMNowPlaying *)opaque;
        @synchronized (session) { session->active = NO; }
        for (NSArray *entry in session->registrations) {
            MPRemoteCommand *command = entry[0];
            [command removeTarget:entry[1]];
            command.enabled = [entry[2] boolValue];
        }
        [session->registrations removeAllObjects];
        MPRemoteCommandCenter.sharedCommandCenter.skipBackwardCommand.preferredIntervals = session->backIntervals;
        MPRemoteCommandCenter.sharedCommandCenter.skipForwardCommand.preferredIntervals = session->forwardIntervals;
        MPNowPlayingInfoCenter *center = MPNowPlayingInfoCenter.defaultCenter;
        center.playbackState = MPNowPlayingPlaybackStateStopped;
        center.nowPlayingInfo = nil;
    }
}
