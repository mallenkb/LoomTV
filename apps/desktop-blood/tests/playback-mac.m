// Exercise the exact client, render context and JSON bridge used by the app.
// Render only to an OpenGL framebuffer. No NSWindow, key events or media session.
#import "../native/player.m"

static void require(BOOL ok, const char *step) {
    if (!ok) { fprintf(stderr, "Failed: %s\n", step); exit(1); }
}
static BOOL sendPlayer(NSArray *command) {
    NSMutableData *line = [[NSJSONSerialization dataWithJSONObject:@{@"command":command} options:0 error:NULL] mutableCopy];
    [line appendBytes:"\n" length:1];
    return loom_player_write(line.bytes,line.length) == 1;
}
static double position;
static BOOL loaded, paused, ended, rejected;
static NSInteger tracks;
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
            id value=msg[@"data"];
            if (!value || value==NSNull.null) continue;
            if ([msg[@"name"] isEqual:@"time-pos"]) position=[value doubleValue];
            if ([msg[@"name"] isEqual:@"pause"]) paused=[value boolValue];
            if ([msg[@"name"] isEqual:@"eof-reached"]) ended=[value boolValue];
            if ([msg[@"name"] isEqual:@"track-list"]) tracks=[value count];
        }
        [NSRunLoop.currentRunLoop runUntilDate:[NSDate dateWithTimeIntervalSinceNow:0.01]];
    }
}
static void until(BOOL (^done)(void), const char *step) {
    NSTimeInterval deadline=NSProcessInfo.processInfo.systemUptime+5;
    while (!done() && NSProcessInfo.processInfo.systemUptime<deadline) pump();
    require(done(),step);
}
static uint64_t sampleFrame(LMView *view) {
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
        glTexImage2D(GL_TEXTURE_2D,0,GL_RGBA8,320,180,0,GL_RGBA,GL_UNSIGNED_BYTE,NULL);
        glFramebufferTexture2D(GL_FRAMEBUFFER,GL_COLOR_ATTACHMENT0,GL_TEXTURE_2D,texture,0);
        require(glCheckFramebufferStatus(GL_FRAMEBUFFER)==GL_FRAMEBUFFER_COMPLETE,"offscreen target");
        mpv_opengl_fbo fbo={(int)fb,320,180,GL_RGBA8};
        int block=0;
        mpv_render_param params[]={{LM_GL_FBO,&fbo},{LM_BLOCK_FOR_TARGET_TIME,&block},{0,NULL}};
        require(view->api.mpv_render_context_render(view->renderer,params)>=0,"render");
        glBindFramebuffer(GL_FRAMEBUFFER,fb);
        uint8_t pixels[320*180*4];
        glReadPixels(0,0,320,180,GL_RGBA,GL_UNSIGNED_BYTE,pixels);
        for(int i=0;i<sizeof pixels;i+=4) checksum+=(i+1ULL)*(pixels[i]+pixels[i+1]+pixels[i+2]);
        glBindFramebuffer(GL_FRAMEBUFFER,0);
        glDeleteTextures(1,&texture);
        glDeleteFramebuffers(1,&fb);
        CGLUnlockContext(cgl);
    });
    require(checksum>0,"nonblack decoded frame");
    return checksum;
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
    require(sendPlayer(@[@"loadfile", @(url)]), "load HLS");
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

int main(int argc,char **argv) {
    @autoreleasepool {
        alarm(35);
        require(argc==5,"library, playlist and fixture CAs");
        [NSApplication.sharedApplication setActivationPolicy:NSApplicationActivationPolicyProhibited];
        LMEngine *core = openEngine(argv[1]);
        require(sendPlayer(@[@"loadfile",@"sample.mkv"]), "loadfile");
        until(^BOOL{return loaded && tracks>=3 && position>.35;},"video playback and audio tracks");
        uint64_t first=sampleFrame(core->view);
        require(sendPlayer(@[@"set_property",@"pause",@YES]), "pause");
        until(^BOOL{return paused;},"paused event");
        require(sendPlayer(@[@"seek",@3,@"absolute+exact"]), "seek");
        until(^BOOL{return position>2.9 && position<3.1;},"seek on the timeline");
        require(first!=sampleFrame(core->view),"changing video frames");
        puts("Decoded and rendered changing frames, paused and sought.");
        require(sendPlayer(@[@"set_property",@"aid",@2]),"audio selection");
        require(sendPlayer(@[@"set_property",@"audio-delay",@0.05]),"audio sync");
        require(sendPlayer(@[@"set_property",@"volume",@42]),"volume");
        require(sendPlayer(@[@"cycle",@"mute"]),"mute");
        require(sendPlayer(@[@"sub-add",@"sample.srt",@"select"]),"subtitle");
        until(^BOOL{return tracks>=4;},"subtitle attached");
        puts("Changed audio track, sync, volume and mute. Loaded subtitle.");
        // Both seek targets straddle a cue change within one 250 ms step.
        until(^BOOL{return [property(core,"sub-text") isEqual:@"Second"];},"cue after seek");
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
        require(!isHTTPSPlaylist(@"https://127.0.0.1/clip.ts?name=x.m3u8") &&
                !isHTTPSPlaylist(@"http://127.0.0.1/clip.m3u8") &&
                isHTTPSPlaylist(@"https://127.0.0.1/clip.M3U8?test=1"), "HLS opt-in scope");
        NSString *url = @(argv[2]);
        NSString *file = [url stringByReplacingOccurrencesOfString:@"index.m3u8" withString:@"local.m3u8"];
        NSString *http = [url stringByReplacingOccurrencesOfString:@"index.m3u8" withString:@"cleartext.m3u8"];
        streamFixture(argv[1], argv[2], argv[3], NULL);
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
