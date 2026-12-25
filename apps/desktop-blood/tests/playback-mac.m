// Exercise the exact client, render context and JSON bridge used by the app.
// Render only to an OpenGL framebuffer. No NSWindow, key events or media session.
#import <Cocoa/Cocoa.h>
#import <OpenGL/gl3.h>

// The production post-process reads and draws the window's back buffer.
// Give only that pass our RGBA attachment as its default target. Shader,
// geometry, blending and all intermediate textures stay on the real GPU.
static _Thread_local GLuint sampleTarget;
static GLuint outputFramebuffer(GLuint fb) { return fb ? fb : sampleTarget; }
static GLenum outputBuffer(GLenum buffer) {
    return sampleTarget && buffer == GL_BACK ? GL_COLOR_ATTACHMENT0 : buffer;
}
#define glBindFramebuffer(target, fb) glBindFramebuffer((target), outputFramebuffer(fb))
#define glDrawBuffer(buffer) glDrawBuffer(outputBuffer(buffer))
#define glReadBuffer(buffer) glReadBuffer(outputBuffer(buffer))
#import "../native/player.m"
#undef glReadBuffer
#undef glDrawBuffer
#undef glBindFramebuffer

static void require(BOOL ok, const char *step) {
    if (!ok) { fprintf(stderr, "Failed: %s\n", step); exit(1); }
}
static BOOL requestPlayer(NSArray *command, NSInteger request) {
    NSMutableData *line = [[NSJSONSerialization dataWithJSONObject:@{@"command":command, @"request_id":@(request)} options:0 error:NULL] mutableCopy];
    [line appendBytes:"\n" length:1];
    return loom_player_write(line.bytes,line.length) == 1;
}
static BOOL sendPlayer(NSArray *command) {
    return requestPlayer(command, 0);
}
static double position;
static BOOL loaded, paused, ended, rejected;
static NSInteger tracks, secondary, reply;
static BOOL accepted;
static void pump(void) {
    @autoreleasepool {
        uint8_t bytes[65536];
        for (int i=0;i<80;i++) {
            int64_t count = loom_player_read(bytes,sizeof bytes);
            require(count>=0, "read player event");
            if (!count) break;
            NSDictionary *msg=[NSJSONSerialization JSONObjectWithData:[NSData dataWithBytes:bytes length:count] options:0 error:NULL];
            if ([msg[@"event"] isEqual:@"file-loaded"]) loaded=YES;
            if ([msg[@"event"] isEqual:@"end-file"] && [msg[@"reason"] isEqual:@"error"]) rejected=YES;
            if ([msg[@"request_id"] integerValue]>=2) {
                reply=[msg[@"request_id"] integerValue];
                accepted=[msg[@"error"] isEqual:@"success"];
            }
            id value=msg[@"data"];
            if (!value || value==NSNull.null) continue;
            if ([msg[@"name"] isEqual:@"time-pos"]) position=[value doubleValue];
            if ([msg[@"name"] isEqual:@"pause"]) paused=[value boolValue];
            if ([msg[@"name"] isEqual:@"eof-reached"]) ended=[value boolValue];
            if ([msg[@"name"] isEqual:@"track-list"]) tracks=[value count];
            if ([msg[@"name"] isEqual:@"secondary-sid"]) secondary=[value integerValue];
        }
        [NSRunLoop.currentRunLoop runUntilDate:[NSDate dateWithTimeIntervalSinceNow:0.01]];
    }
}
static void until(BOOL (^done)(void), const char *step) {
    NSTimeInterval deadline=NSProcessInfo.processInfo.systemUptime+5;
    while (!done() && NSProcessInfo.processInfo.systemUptime<deadline) pump();
    require(done(),step);
}
static uint64_t drawFrame(LMView *view, const uint8_t *fixture, uint8_t *copy) {
    __block uint64_t checksum=0;
    dispatch_sync(view->renderQueue,^{
        NSOpenGLContext *context=view.renderContext;
        CGLContextObj cgl=context.CGLContextObj;
        CGLLockContext(cgl);
        [context makeCurrentContext];
        GLuint fb=0,texture=0;
        glGenFramebuffers(1,&fb);
        glBindFramebuffer(GL_FRAMEBUFFER,fb);
        glGenTextures(1,&texture);
        glBindTexture(GL_TEXTURE_2D,texture);
        glTexImage2D(GL_TEXTURE_2D,0,GL_RGBA8,320,180,0,GL_RGBA,GL_UNSIGNED_BYTE,fixture);
        glFramebufferTexture2D(GL_FRAMEBUFFER,GL_COLOR_ATTACHMENT0,GL_TEXTURE_2D,texture,0);
        require(glCheckFramebufferStatus(GL_FRAMEBUFFER)==GL_FRAMEBUFFER_COMPLETE,"offscreen target");
        if (!fixture) {
            mpv_opengl_fbo fbo={(int)fb,320,180,GL_RGBA8};
            int block=0, flip=1;
            mpv_render_param params[]={{LM_GL_FBO,&fbo},{LM_FLIP_Y,&flip},{LM_BLOCK_FOR_TARGET_TIME,&block},{0,NULL}};
            require(view->api.mpv_render_context_render(view->renderer,params)>=0,"render");
        }
        glBindFramebuffer(GL_FRAMEBUFFER,fb);
        sampleTarget = fb;
        [view.subtitleBlur renderWidth:320 height:180];
        sampleTarget = 0;
        glBindFramebuffer(GL_FRAMEBUFFER,fb);
        glReadBuffer(GL_COLOR_ATTACHMENT0);
        uint8_t pixels[320*180*4];
        glReadPixels(0,0,320,180,GL_RGBA,GL_UNSIGNED_BYTE,pixels);
        if (copy) memcpy(copy, pixels, sizeof pixels);
        for(int i=0;i<sizeof pixels;i+=4) checksum+=(i+1ULL)*(pixels[i]+pixels[i+1]+pixels[i+2]);
        glBindFramebuffer(GL_FRAMEBUFFER,0);
        glDeleteTextures(1,&texture);
        glDeleteFramebuffers(1,&fb);
        CGLUnlockContext(cgl);
    });
    require(checksum>0,"nonblack decoded frame");
    return checksum;
}
static uint64_t readFrame(LMView *view, uint8_t *copy) { return drawFrame(view, NULL, copy); }
static uint64_t sampleFrame(LMView *view) { return readFrame(view, NULL); }

// The Gaussian integral predicts the response to a step at any distance.
// Red and green measure each axis. The blue strip measures frame-edge samples.
static double gaussianStep(double distance, double sigma) {
    return 0.5 * (1 + erf(distance / (sigma * sqrt(2.0))));
}

// Account for the two reflected transitions nearest the viewport. At 2x
// the 24-point kernel reaches past the edge of this small framebuffer.
static double reflectedStep(double x, double midpoint, double sigma) {
    return gaussianStep(x-midpoint, sigma) + gaussianStep(-x-midpoint, sigma)
        - gaussianStep(x-3*midpoint, sigma);
}

static void backdropProfile(LMView *view) {
    static uint8_t input[320*180*4], output[320*180*4];
    for (int y=0; y<180; y++) for (int x=0; x<320; x++) {
        int i = (320*y+x)*4;
        input[i] = x >= 160 ? 255 : 0;
        input[i+1] = y >= 90 ? 255 : 0;
        input[i+2] = x < 8 ? 255 : 0;
        input[i+3] = 255;
    }
    LoomBackdrops *blur = (LoomBackdrops *)view.subtitleBlur;
    for (int scale=1; scale<=2; scale++) for (int css=12; css<=24; css+=12) {
        NSArray *shapes = @[@[@0,@0,@(320/scale),@(180/scale),@0,@(css),@1]];
        dispatch_sync(view->renderQueue, ^{
            blur.pointWidth = 320.0/scale;
            [blur setBackdrops:shapes];
        });
        drawFrame(view, input, output);
        int error[3] = {0};
        double sigma = css*scale, saturation = css == 24 ? 1.3 : 1.0;
        for (int y=0; y<180; ++y) for (int x=0; x<320; ++x) {
            double c[] = {reflectedStep(x+0.5, 160, sigma), reflectedStep(y+0.5, 90, sigma),
                gaussianStep(8-x-0.5, sigma) - gaussianStep(-8-x-0.5, sigma)};
            double luma = 0.213*c[0] + 0.715*c[1] + 0.072*c[2];
            for (int k=0; k<3; k++) {
                double value = luma + saturation*(c[k]-luma);
                int expected = lround(255 * fmin(1, fmax(0, value)));
                int delta = abs(expected - output[4*(320*y+x)+k]);
                error[k] = MAX(error[k], delta);
            }
        }
        printf("Backdrop %dpx at %dx: max RGB error %d/%d/%d\n",css,scale,error[0],error[1],error[2]);
        // Allow interpolation and 8-bit rounding between the three reductions.
        for (int k=0; k<3; k++) require(error[k] <= 9, "backdrop Gaussian width, saturation and edge reflection");
    }
}

static void controlBackdrops(LMEngine *core) {
    LMView *view = core->view;
    dispatch_sync(view->renderQueue, ^{ view.subtitleBlur = [LoomBackdrops new]; });
    require(paused && !surface.window, "paused offscreen control fixture");
    require(sendPlayer(@[@"seek", @3.375, @"absolute+exact"]), "fractional seek accepted");
    until(^BOOL{ return fabs(position - 3.375) < 0.045; }, "fractional seek within one video frame");
    static uint8_t raw[320*180*4], half[320*180*4], full[320*180*4];
    uint64_t before = readFrame(view, raw);
    // Use both CSS blur strengths on distinct rows and a rounded outline.
    for (NSNumber *alpha in @[@0, @0.5, @1]) {
        NSArray *shapes = @[@[@24, @16, @272, @60, @20, @24, alpha],
                            @[@24, @104, @272, @60, @12, @12, alpha]];
        require(sendPlayer(@[@"loom-backdrops", shapes]), "set player control blur");
        uint64_t checksum = readFrame(view, alpha.doubleValue == 1 ? full : half);
        require(alpha.doubleValue == 0 ? checksum == before : checksum != before,
                "paused frame checksum follows control opacity");
    }
    unsigned top = 0, bottom = 0;
    for (int y=0; y<180; ++y) for (int x=0; x<320; ++x) {
        int i = ((179-y)*320 + x)*4;
        BOOL outside = x < 24 || x >= 296 || y < 16 || y >= 164 ||
                       (y >= 76 && y < 104) || (x < 27 && y < 19);
        for (int c=0; c<3; ++c) {
            int delta = abs(full[i+c] - raw[i+c]);
            if (outside) require(delta == 0, "uncovered video and rounded corners unchanged");
            require(abs(2*half[i+c] - full[i+c] - raw[i+c]) <= 3, "half-opacity pixel blend");
            if (delta > 5) {
                if (y < 90) ++top; else ++bottom;
            }
        }
    }
    require(top > 1000 && bottom > 1000, "both control blur kernels affect the video");
    // At a fractional left edge the first covered pixel has its center
    // outside the shape, but a quarter of its area is inside the blur.
    require(sendPlayer(@[@"loom-backdrops", @[@[@24.75,@16,@272,@60,@20,@24,@1]]]), "fractional control edge");
    readFrame(view, half);
    unsigned changed = 0;
    for (int y=37; y<55; y++) for (int c=0; c<3; c++) {
        int i = ((179-y)*320+24)*4+c;
        require(abs(4*half[i] - full[i] - 3*raw[i]) <= 5, "fractional edge coverage");
        if (abs(half[i] - raw[i]) > 2) ++changed;
    }
    require(changed > 0, "partial edge includes video blur");
    backdropProfile(view);
    require(sendPlayer(@[@"loom-backdrops", @[]]), "remove control blur");
    require(sampleFrame(view) == before && paused && !surface.window, "unblurred frame restored");
    puts("GPU control blur, rounded clipping, opacity and removal passed on a paused 3.375s frame.");
}

// Read back the live decoder/filter state, not only command acceptance.
static id property(LMEngine *core, const char *key) {
    int (*get)(mpv_handle *, const char *, mpv_format, void *) = dlsym(core->library, "mpv_get_property");
    require(get != NULL, "read libmpv property");
    mpv_node node = {0};
    if (get(core->player, key, MPV_FORMAT_NODE, &node) < 0) return nil;
    unsigned budget = 1024;
    id value = nodeValue(&node, 0, &budget);
    core->api.mpv_free_node_contents(&node);
    return value;
}

static LMEngine *openEngine(const char *path) {
    char err[512] = {0};
    embedded = loom_mpv_create(path, err, sizeof err);
    require(embedded != NULL, "open packaged libmpv");
    LMEngine *core = (__bridge LMEngine *)embedded;
    require(core->api.mpv_set_property_string(core->player, "options/ao", "null") >= 0, "silent audio sink");
    surface = [[LoomMovieSurface alloc] initWithFrame:NSMakeRect(0, 0, 320, 180)];
    require(loom_mpv_attach(embedded, (__bridge void *)surface, err, sizeof err) >= 0, "attach renderer");
    require(!surface.window, "no window");
    return core;
}

static void closeEngine(void) {
    loom_mpv_destroy(embedded);
    embedded = NULL;
    surface = nil;
    loaded = paused = ended = rejected = NO;
    position = 0;
    tracks = 0;
}

static void checkServicePlayback(const char *path) {
    LMEngine *core = openEngine(path);
    serviceEngine = YES;
    NSDictionary *attrs = [NSFileManager.defaultManager attributesOfItemAtPath:@"sample.mkv" error:NULL];
    NSString *file = [@"loomservice://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/7/" stringByAppendingString:[attrs[NSFileSize] stringValue]];
    require(sendPlayer(@[@"loadfile", file]), "bind synthetic video to private callback");
    until(^BOOL{return loaded && position > .35;}, "decoding through the range reader");
    require([property(core, "path") isEqual:@"loomservice://selected"], "hide service file identifier");
    uint64_t before = sampleFrame(core->view);
    require(sendPlayer(@[@"seek", @5, @"absolute+exact"]), "seek in private stream");
    until(^BOOL{return position > 4.9;}, "private stream seek completed");
    require(sampleFrame(core->view) != before, "different private stream frame");
    require(!sendPlayer(@[@"loadfile", file]), "refuse a second load on the same callback");
    closeEngine();
    serviceEngine = NO;
    puts("Decoded and sought in a synthetic service stream through the packaged range reader.");
}

static void captionAppearance(LMEngine *core) {
    uint64_t before=sampleFrame(core->view);
    NSArray *settings = @[
        @[@"sub-font-size", @48], @[@"sub-bold", @"yes"], @[@"sub-border-style", @"background-box"],
        @[@"sub-shadow-offset", @6], @[@"sub-color", @"#ffffff00"], @[@"sub-border-color", @"#ff000000"],
        @[@"sub-back-color", @"#b3000000"], @[@"sub-border-size", @0], @[@"sub-pos", @82]
    ];
    for (NSArray *pair in settings) {
        require(sendPlayer(@[@"set_property", pair[0], pair[1]]), [pair[0] UTF8String]);
    }
    until(^BOOL{ return [property(core,"sub-font-size") intValue]==48 &&
        [property(core,"sub-pos") intValue]==82 &&
        [property(core,"sub-border-style") isEqual:@"background-box"] &&
        sampleFrame(core->view)!=before; }, "subtitle appearance changes the paused frame");
    require(sendPlayer(@[@"observe_property",@9,@"secondary-sid"]), "observe secondary selection");
    require(sendPlayer(@[@"sub-add",@"second.srt",@"auto"]), "add a second subtitle file");
    until(^BOOL{ return tracks>=5; }, "second file attached");
    require(sendPlayer(@[@"set_property",@"secondary-sid",@2]), "choose second subtitle");
    until(^BOOL{ return secondary==2 && [property(core,"sub-text") isEqual:@"Second"] &&
        [property(core,"secondary-sub-text") isEqual:@"Alternate"]; }, "simultaneous primary and secondary cues");
    NSArray *list = property(core,"track-list");
    for (NSDictionary *track in list) {
        if (![track[@"type"] isEqual:@"sub"]) continue;
        require([track[@"external"] boolValue] && [track[@"external-filename"] length]>0, "external track path");
        require([track[@"main-selection"] integerValue]==[track[@"id"] integerValue]-1, "primary vs secondary selection");
    }
    require(sendPlayer(@[@"set_property",@"secondary-sid",@"no"]), "turn off second subtitle");
    until(^BOOL{ return !secondary && [property(core,"sub-text") isEqual:@"Second"]; }, "primary cue preserved");
    puts("Rendered caption appearance changes and two simultaneous subtitle tracks.");
}

static void pictureAndSound(LMEngine *core) {
    require(sendPlayer(@[@"set_property", @"video-aspect-override", @"4:3"]), "change aspect ratio");
    require(fabs([property(core, "video-aspect-override") doubleValue] - 4.0/3) < .01, "aspect ratio applied");
    require(sendPlayer(@[@"set_property", @"video-aspect-override", @"-1"]), "restore aspect ratio");
    require(sendPlayer(@[@"set_property", @"video-rotate", @90]), "rotate picture");
    require([property(core, "video-rotate") intValue] == 90, "rotation applied");
    require(sendPlayer(@[@"set_property", @"video-rotate", @0]), "reset rotation");
    NSString *crop = @"@loomcrop:lavfi=[crop=w='min(iw,ih*4/3)':h='min(ih,iw/(4/3))']";
    require(sendPlayer(@[@"set_property", @"vf", crop]), "set crop");
    until(^BOOL{ return [property(core, "video-out-params/w") intValue] == 240; }, "cropped frame width");
    require(sendPlayer(@[@"set_property", @"vf", @""]), "reset crop");
    until(^BOOL{ return [property(core, "video-out-params/w") intValue] == 320; }, "uncropped frame width");
    NSString *filters = @"lavfi=[equalizer=f=2400:t=q:w=1:g=4],lavfi=[dynaudnorm=f=150:g=5:p=0.9]";
    require(sendPlayer(@[@"set_property", @"af", filters]), "apply audio filters");
    NSString *chain = [property(core, "af") description];
    require([chain containsString:@"equalizer"] && [chain containsString:@"dynaudnorm"], "both audio filters active");
    puts("Verified aspect, rotation, crop, dialogue EQ and volume normalization.");
}

static void streamFixture(const char *library, const char *url, const char *ca, const char *denied) {
    LMEngine *core = openEngine(library);
    require(configureNetworkPlayback(core), "app network settings");
    require(core->api.mpv_set_property_string(core->player, "options/tls-ca-file", ca) >= 0, "fixture CA");
    require([property(core, "options/tls-verify") boolValue], "TLS verification enabled");
    require(loom_player_url((const uint8_t *)url, strlen(url)), "HTTPS URL accepted");
    require([property(core, "options/access-references") boolValue] == NO, "ordinary references blocked");
    if (needsStreamProbe(@(url))) {
        // The real public-address check rejects loopback. Supply only its
        // classification here and exercise the actual TLS playback path.
        NSDictionary *message = @{@"command": @[@"loadfile", @(url)]};
        require(!finishStreamProbe(core, message, 20), "reject untrusted stream format");
        require(finishStreamProbe(core, message, 10), "load extensionless HLS");
    } else require(sendPlayer(@[@"loadfile", @(url)]), "load HLS");
    if (denied) {
        until(^BOOL{ return rejected || loaded; }, denied);
        require(rejected && !loaded && !tracks, denied);
        closeEngine();
        return;
    }
    until(^BOOL{ return loaded && tracks >= 2 && position > .25; }, "HLS playback");
    uint64_t first = sampleFrame(core->view);
    until(^BOOL{ return position > 1.6; }, "HLS segment transition");
    require(first != sampleFrame(core->view), "changing HLS video frames");
    require(!surface.window, "HLS stays offscreen");
    closeEngine();
    puts("Played multiple HTTPS HLS segments over loopback with TLS verification.");
}

#include "player-tray.h"

int main(int argc,char **argv) {
    @autoreleasepool {
        alarm(35);
        checkTrayBlur();
        require(argc==6,"library, playlist, fixture CAs and detected offset");
        [NSApplication.sharedApplication setActivationPolicy:NSApplicationActivationPolicyProhibited];
        LMEngine *core = openEngine(argv[1]);
        require(sendPlayer(@[@"loadfile",@"sample.mkv"]), "loadfile");
        until(^BOOL{return loaded && tracks>=3 && position>.35;},"video playback and audio tracks");
        require(tracks==3, "local sidecar discovery is off until an adult opts in");
        uint64_t first=sampleFrame(core->view);
        require(sendPlayer(@[@"set_property",@"pause",@YES]), "pause");
        until(^BOOL{return paused;},"paused event");
        controlBackdrops(core);
        require(sendPlayer(@[@"seek",@3,@"absolute+exact"]), "seek");
        until(^BOOL{return position>2.9 && position<3.1;},"seek on the timeline");
        require(first!=sampleFrame(core->view),"changing video frames");
        puts("Decoded and rendered changing frames, paused and sought.");
        require(sendPlayer(@[@"set_property",@"aid",@2]),"audio selection");
        require(sendPlayer(@[@"set_property",@"audio-delay",@0.05]),"audio sync");
        require(sendPlayer(@[@"set_property",@"volume",@42]),"volume");
        require(sendPlayer(@[@"cycle",@"mute"]),"mute");
        require(requestPlayer(@[@"sub-add",@"missing.srt",@"select"],2), "queue missing subtitle");
        until(^BOOL{return reply==2;}, "subtitle error response");
        require(!accepted && !ended, "missing subtitle rejected without stopping playback");
        require(requestPlayer(@[@"sub-add",@"sample.srt",@"select"],3),"subtitle");
        until(^BOOL{return tracks>=4 && reply==3 && accepted;},"subtitle attached and acknowledged");
        puts("Changed audio track, sync, volume and mute. Loaded subtitle.");
        // Both seek targets straddle a cue change within one 250 ms step.
        until(^BOOL{return [property(core,"sub-text") isEqual:@"Second"];},"cue after seek");
        captionAppearance(core);
        require(sendPlayer(@[@"set_property",@"sub-delay",@0.25]),"delay captions");
        until(^BOOL{return [property(core,"sub-text") isEqual:@"First"];},"delayed cue");
        require(sendPlayer(@[@"set_property",@"speed",@1.5]),"change speed with captions");
        require(sendPlayer(@[@"seek",@5,@"absolute+exact"]),"seek with captions");
        until(^BOOL{return position>4.9 && position<5.1 && [property(core,"sub-text") isEqual:@"Second"];},"cue at changed speed");
        require(sendPlayer(@[@"set_property",@"sub-delay",@-0.25]),"advance captions");
        until(^BOOL{return [property(core,"sub-text") isEqual:@"Third"];},"advanced cue");
        require(sendPlayer(@[@"set_property",@"sub-delay",@0]),"reset captions");
        until(^BOOL{return [property(core,"sub-text") isEqual:@"Second"];},"cue after reset");
        require(sendPlayer(@[@"set_property",@"speed",@1]),"reset speed");
        puts("Subtitle cues matched after positive and negative delay, reset, seek and speed changes.");
        double anchor=position;
        require(sendPlayer(@[@"frame-step"]), "frame-step");
        until(^BOOL{return position>anchor+.02;},"frame advanced");
        require(sendPlayer(@[@"frame-back-step"]),"frame-back-step");
        until(^BOOL{return position<anchor+.02;},"frame rewound");
        pictureAndSound(core);
        require(sendPlayer(@[@"set_property",@"speed",@1.5]),"speed");
        require(sendPlayer(@[@"seek",@8,@"absolute+exact"]),"seek near end");
        require(sendPlayer(@[@"set_property",@"pause",@NO]),"resume");
        until(^BOOL{return ended && position>8.5;},"end of file");
        puts("Frame forward, frame back, playback speed, resume and end of file passed.");
        closeEngine();
        core = openEngine(argv[1]);
        require(sendPlayer(@[@"set_property",@"options/sub-auto",@"exact"]), "enable adult sidecar discovery");
        require(sendPlayer(@[@"loadfile",@"sample.mkv"]), "reload video with matching captions");
        until(^BOOL{return loaded && tracks==4 && position>.35;}, "only exact local subtitle discovered");
        closeEngine();
        puts("Verified isolated playback without sidecars and adult playback with an exact match.");
        core = openEngine(argv[1]);
        require(sendPlayer(@[@"loadfile",@"align.mkv"]), "open alignment fixture");
        until(^BOOL{return loaded && tracks==2;}, "reference track loaded");
        require(sendPlayer(@[@"set_property",@"sid",@1]), "select embedded reference");
        require(sendPlayer(@[@"set_property",@"pause",@YES]), "pause for alignment");
        require(sendPlayer(@[@"seek",@3.5,@"absolute+exact"]), "seek to reference");
        until(^BOOL{return paused && [property(core,"sub-text") isEqual:@"Example dialogue number 1"];}, "embedded reference cue");
        require(requestPlayer(@[@"sub-add",@"early.srt",@"select"],4), "select mistimed external captions");
        until(^BOOL{return reply==4 && accepted && [property(core,"sid") integerValue]==2 &&
            ![property(core,"sub-text") length];}, "external cue ends early");
        require(sendPlayer(@[@"set_property",@"sub-delay",@(atoi(argv[5])/1000.0)]), "apply computed alignment");
        until(^BOOL{return [property(core,"sub-text") isEqual:@"Example dialogue number 1"];}, "aligned external cue");
        closeEngine();
        puts("Computed a 1.25 second offset with the packaged worker and verified the aligned cue in libmpv.");
        checkServicePlayback(argv[1]);
        require(!isHTTPSPlaylist(@"https://127.0.0.1/clip.ts?name=x.m3u8") &&
                !isHTTPSPlaylist(@"http://127.0.0.1/clip.m3u8") &&
                isHTTPSPlaylist(@"https://127.0.0.1/clip.M3U8?test=1"), "HLS opt-in scope");
        NSString *url = @(argv[2]);
        NSString *file = [url stringByReplacingOccurrencesOfString:@"index.m3u8" withString:@"local.m3u8"];
        NSString *http = [url stringByReplacingOccurrencesOfString:@"index.m3u8" withString:@"cleartext.m3u8"];
        streamFixture(argv[1], argv[2], argv[3], NULL);
        NSString *opaque = [url stringByReplacingOccurrencesOfString:@"index.m3u8" withString:@"stream?sample=1"];
        require(needsStreamProbe(opaque) && !needsStreamProbe(@"https://tv.example/clip.mp4?format=m3u8") &&
                !needsStreamProbe(@"relative.mkv"), "probe only unknown remote formats");
        streamFixture(argv[1], opaque.UTF8String, argv[3], NULL);
        streamFixture(argv[1], argv[2], argv[4], "reject untrusted TLS certificate");
        streamFixture(argv[1], file.UTF8String, argv[3], "reject file references in HLS");
        streamFixture(argv[1], http.UTF8String, argv[3], "reject HTTP references in HLS");
        NSString *downgrade = [url stringByReplacingOccurrencesOfString:@"index.m3u8" withString:@"downgrade.m3u8"];
        NSString *untrusted = [url stringByReplacingOccurrencesOfString:@"index.m3u8" withString:@"untrusted.m3u8"];
        streamFixture(argv[1], downgrade.UTF8String, argv[3], "reject segment downgrade to HTTP");
        streamFixture(argv[1], untrusted.UTF8String, argv[3], "reject untrusted segment certificate");
        puts("Rejected untrusted TLS, local files, HTTP segments and HTTPS-to-HTTP redirects.");
    }
    return 0;
}
