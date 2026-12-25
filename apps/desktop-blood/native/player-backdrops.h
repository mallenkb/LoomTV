// The desktop gives every player pill a backdrop blur. Blood paints its controls
// in a Metal plane that cannot read the video below it, so blur the video here,
// inside the frame, before the pills are laid on top. GPU only: the frame is
// halved three times, blurred at that size and drawn back through each pill's
// shape. Runs on the render queue with the view's GL context current.
#define LOOM_BACKDROP_LIMIT 24

@interface LoomBackdrops : LMSubtitleBlur {
    GLuint pass, vertexArray, chain[4], targets[4];
    int chainWidth, chainHeight;
    BOOL broken, shown;
    size_t count;
    float rects[LOOM_BACKDROP_LIMIT][5];
    NSTimeInterval changedAt;
    float fromOpacity;
}
@property(nonatomic, weak) LMView *host;
@property(atomic) double pointWidth;
- (void)setBackdrops:(NSArray *)values;
@end

static const NSTimeInterval backdropFade = 0.16;

@implementation LoomBackdrops
- (float)opacityAt:(NSTimeInterval)now {
    float target = shown ? 1 : 0;
    float t = (float)MIN(1, MAX(0, (now - changedAt) / backdropFade));
    return fromOpacity + (target - fromOpacity) * t;
}
// Keep the last shapes while they fade out with the controls.
- (void)setBackdrops:(NSArray *)values {
    BOOL next = values.count > 0;
    if (next != shown) {
        NSTimeInterval now = NSProcessInfo.processInfo.systemUptime;
        fromOpacity = [self opacityAt:now];
        shown = next;
        changedAt = now;
    }
    if (!next) return;
    count = MIN(values.count, (NSUInteger)LOOM_BACKDROP_LIMIT);
    for (size_t i = 0; i < count; i++)
        for (size_t j = 0; j < 5; j++) rects[i][j] = [values[i][j] floatValue];
}
- (BOOL)preparePass {
    if (pass) return YES;
    if (broken) return NO;
    broken = YES;
    const char *vertex = "#version 150\n"
        "uniform vec4 area; out vec2 uv; out vec2 corner;"
        "void main(){ corner=vec2(gl_VertexID&1,gl_VertexID>>1); uv=area.xy+corner*area.zw;"
        "gl_Position=vec4(uv*2.0-1.0,0,1); }";
    // stage 0 blurs along stepUV. Stage 1 draws the pill: CSS saturate(130%)
    // over the blurred picture, with an antialiased rounded edge.
    const char *fragment = "#version 150\n"
        "uniform sampler2D picture; uniform vec2 stepUV; uniform int stage; uniform vec2 size;"
        "uniform float radius, opacity; in vec2 uv; in vec2 corner; out vec4 result;"
        "void main(){ if(stage==0){ vec4 sum=vec4(0); float total=0;"
        "for(int i=-16;i<=16;i++){ float d=float(i)/5.5; float w=exp(-0.5*d*d);"
        "sum+=texture(picture,uv+float(i)*stepUV)*w; total+=w; } result=sum/total; return; }"
        "vec3 c=texture(picture,uv).rgb; float g=dot(c,vec3(0.2126,0.7152,0.0722));"
        "c=clamp(mix(vec3(g),c,1.3),0.0,1.0);"
        "vec2 p=abs((corner-0.5)*size)-size*0.5+radius;"
        "float d=length(max(p,0.0))+min(max(p.x,p.y),0.0)-radius;"
        "result=vec4(c,clamp(0.5-d,0.0,1.0)*opacity); }";
    GLuint vs = lmBlurShader(GL_VERTEX_SHADER, vertex), fs = lmBlurShader(GL_FRAGMENT_SHADER, fragment);
    if (vs && fs) {
        GLuint built = glCreateProgram();
        glAttachShader(built, vs); glAttachShader(built, fs);
        glBindFragDataLocation(built, 0, "result");
        glLinkProgram(built);
        GLint ok = 0;
        glGetProgramiv(built, GL_LINK_STATUS, &ok);
        if (ok) pass = built; else glDeleteProgram(built);
    }
    if (vs) glDeleteShader(vs);
    if (fs) glDeleteShader(fs);
    if (!pass) { NSLog(@"LoomTV control blur shader did not build."); return NO; }
    broken = NO;
    glGenVertexArrays(1, &vertexArray);
    glGenTextures(4, chain);
    glGenFramebuffers(4, targets);
    return YES;
}
- (void)renderWidth:(int)width height:(int)height {
    [super renderWidth:width height:height];
    NSTimeInterval now = NSProcessInfo.processInfo.systemUptime;
    float opacity = [self opacityAt:now];
    if (!count || width < 16 || height < 16) return;
    if (now - changedAt < backdropFade) {
        // A paused video sends no more frames, so finish the fade ourselves.
        __weak LMView *view = self.host;
        dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 12 * NSEC_PER_MSEC), dispatch_get_main_queue(), ^{
            LMView *strong = view;
            if (strong && !atomic_load(&strong->disposed)) [strong scheduleRender:YES];
        });
    }
    if (opacity <= 0.003 || ![self preparePass]) return;
    glActiveTexture(GL_TEXTURE0);
    if (chainWidth != width || chainHeight != height) {
        chainWidth = width; chainHeight = height;
        for (int i = 0; i < 4; i++) {
            int shift = i < 3 ? i + 1 : 3;
            glBindTexture(GL_TEXTURE_2D, chain[i]);
            glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MIN_FILTER, GL_LINEAR);
            glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MAG_FILTER, GL_LINEAR);
            glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_WRAP_S, GL_CLAMP_TO_EDGE);
            glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_WRAP_T, GL_CLAMP_TO_EDGE);
            glTexImage2D(GL_TEXTURE_2D, 0, GL_RGBA8, MAX(1, width >> shift), MAX(1, height >> shift), 0, GL_RGBA, GL_UNSIGNED_BYTE, NULL);
            glBindFramebuffer(GL_FRAMEBUFFER, targets[i]);
            glFramebufferTexture2D(GL_FRAMEBUFFER, GL_COLOR_ATTACHMENT0, GL_TEXTURE_2D, chain[i], 0);
            if (glCheckFramebufferStatus(GL_FRAMEBUFFER) != GL_FRAMEBUFFER_COMPLETE) {
                chainWidth = 0;
                glBindFramebuffer(GL_FRAMEBUFFER, 0); glBindTexture(GL_TEXTURE_2D, 0);
                return;
            }
        }
    }
    glDisable(GL_SCISSOR_TEST); glDisable(GL_DEPTH_TEST); glDisable(GL_BLEND);
    for (int i = 0; i < 3; i++) {
        glBindFramebuffer(GL_READ_FRAMEBUFFER, i ? targets[i - 1] : 0);
        glReadBuffer(i ? GL_COLOR_ATTACHMENT0 : GL_BACK);
        glBindFramebuffer(GL_DRAW_FRAMEBUFFER, targets[i]);
        glDrawBuffer(GL_COLOR_ATTACHMENT0);
        glBlitFramebuffer(0, 0, MAX(1, width >> i), MAX(1, height >> i), 0, 0, MAX(1, width >> (i + 1)), MAX(1, height >> (i + 1)),
                          GL_COLOR_BUFFER_BIT, GL_LINEAR);
    }
    float scale = self.pointWidth > 0 ? width / self.pointWidth : 1;
    float reach = 24 * scale / 8 / 5.5f;
    int w = MAX(1, width >> 3), h = MAX(1, height >> 3);
    glUseProgram(pass); glBindVertexArray(vertexArray);
    glUniform1i(glGetUniformLocation(pass, "picture"), 0);
    glUniform1i(glGetUniformLocation(pass, "stage"), 0);
    glUniform4f(glGetUniformLocation(pass, "area"), 0, 0, 1, 1);
    glViewport(0, 0, w, h);
    glBindFramebuffer(GL_FRAMEBUFFER, targets[3]); glDrawBuffer(GL_COLOR_ATTACHMENT0);
    glBindTexture(GL_TEXTURE_2D, chain[2]);
    glUniform2f(glGetUniformLocation(pass, "stepUV"), reach / w, 0);
    glDrawArrays(GL_TRIANGLE_STRIP, 0, 4);
    glBindFramebuffer(GL_FRAMEBUFFER, targets[2]); glDrawBuffer(GL_COLOR_ATTACHMENT0);
    glBindTexture(GL_TEXTURE_2D, chain[3]);
    glUniform2f(glGetUniformLocation(pass, "stepUV"), 0, reach / h);
    glDrawArrays(GL_TRIANGLE_STRIP, 0, 4);
    glBindFramebuffer(GL_FRAMEBUFFER, 0); glDrawBuffer(GL_BACK);
    glViewport(0, 0, width, height);
    glBindTexture(GL_TEXTURE_2D, chain[2]);
    glEnable(GL_BLEND); glBlendFuncSeparate(GL_SRC_ALPHA, GL_ONE_MINUS_SRC_ALPHA, GL_ZERO, GL_ONE);
    glUniform1i(glGetUniformLocation(pass, "stage"), 1);
    glUniform1f(glGetUniformLocation(pass, "opacity"), opacity);
    for (size_t i = 0; i < count; i++) {
        float x = rects[i][0] * scale, y = rects[i][1] * scale, rw = rects[i][2] * scale, rh = rects[i][3] * scale;
        glUniform4f(glGetUniformLocation(pass, "area"), x / width, 1 - (y + rh) / height, rw / width, rh / height);
        glUniform2f(glGetUniformLocation(pass, "size"), rw, rh);
        glUniform1f(glGetUniformLocation(pass, "radius"), MIN(rects[i][4] * scale, MIN(rw, rh) / 2));
        glDrawArrays(GL_TRIANGLE_STRIP, 0, 4);
    }
    glDisable(GL_BLEND);
    glBindVertexArray(0); glUseProgram(0); glBindTexture(GL_TEXTURE_2D, 0);
}
- (void)dispose {
    [super dispose];
    if (targets[0]) glDeleteFramebuffers(4, targets);
    if (chain[0]) glDeleteTextures(4, chain);
    if (vertexArray) glDeleteVertexArrays(1, &vertexArray);
    if (pass) glDeleteProgram(pass);
    memset(targets, 0, sizeof targets); memset(chain, 0, sizeof chain);
    vertexArray = pass = 0; chainWidth = chainHeight = 0; count = 0;
}
@end
