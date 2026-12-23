/* macOS VLC output, manual reference counting. Only the VLC vout thread owns
 * this state. Metal encodes the transform and overlays into one Metal
 * command buffer. The display callback never waits for the GPU. */
#import <CoreVideo/CVMetalTextureCache.h>
#import <Metal/Metal.h>

typedef struct {
    IOSurfaceRef surface;
    id<MTLTexture> texture;
    id<MTLCommandBuffer> work;
    CVPixelBufferRef input;
    CVMetalTextureRef plane[2];
} loom_target_t;

typedef struct {
    bool enabled;
    id<MTLCommandQueue> queue;
    CVMetalTextureCacheRef cache;
    id<MTLRenderPipelineState> video, overlay;
    loom_target_t slots[3], *prepared, *shown;
    vout_display_place_t place;
    uint64_t last_use, retry_after;
    unsigned consecutive_late;
} loom_metal_t;

static _Atomic(uint64_t) metal_frames, metal_late, metal_bytes;
__attribute__((visibility("default"))) uint64_t loom_vlc_metal_frames(void)
{
    return atomic_load_explicit(&metal_frames, memory_order_relaxed);
}
__attribute__((visibility("default"))) uint64_t loom_vlc_metal_late(void)
{
    return atomic_load_explicit(&metal_late, memory_order_relaxed);
}

static void MetalBytes(loom_metal_t *m)
{
    uint64_t n = 0;
    for (unsigned i = 0; i < ARRAY_SIZE(m->slots); ++i)
        if (m->slots[i].surface) n += IOSurfaceGetAllocSize(m->slots[i].surface);
    atomic_store_explicit(&metal_bytes, n, memory_order_relaxed);
}

static void MetalReleaseInput(loom_target_t *slot)
{
    for (int i = 0; i < 2; ++i) {
        if (slot->plane[i]) CFRelease(slot->plane[i]);
        slot->plane[i] = NULL;
    }
    if (slot->input) CVPixelBufferRelease(slot->input);
    slot->input = NULL;
    [slot->work release];
    slot->work = nil;
}

static void MetalRelease(loom_target_t *slot)
{
    MetalReleaseInput(slot);
    [slot->texture release];
    if (slot->surface) CFRelease(slot->surface);
    *slot = (loom_target_t){0};
}

static void MetalTrim(loom_metal_t *m, bool closing)
{
    bool busy = false;
    for (unsigned i = 0; i < ARRAY_SIZE(m->slots); ++i) {
        loom_target_t *slot = &m->slots[i];
        if (slot->work && slot->work.status < MTLCommandBufferStatusCompleted) {
            if (!closing) { busy = true; continue; }
            [slot->work waitUntilCompleted];
        }
        MetalRelease(slot);
    }
    m->shown = m->prepared = NULL;
    MetalBytes(m);
    if (busy) return;
    [m->video release];
    [m->overlay release];
    if (m->cache) CFRelease(m->cache);
    [m->queue release];
    m->cache = NULL;
    m->video = m->overlay = nil;
    m->queue = nil;
    m->last_use = 0;
}

// Compile only when a frame actually needs composition. The test for BT.709
// below is essential: the shader intentionally has no HDR transfer function.
#define LOOM_MSL(...) @#__VA_ARGS__
static bool MetalPipelines(loom_metal_t *m)
{
    id<MTLDevice> device = MTLCreateSystemDefaultDevice();
    m->queue = [device newCommandQueue];
    [device release];
    if (!m->queue || CVMetalTextureCacheCreate(NULL, NULL, m->queue.device, NULL, &m->cache))
        return false;
    NSString *source = @"#include <metal_stdlib>\n" LOOM_MSL(
        using namespace metal;
        struct Vertex { float4 pos [[position]]; float2 uv; };
        vertex Vertex loomVertex(uint index [[vertex_id]], constant float4 *v [[buffer(0)]]) {
            return Vertex{float4(v[index].xy, 0, 1), v[index].zw};
        }
        constexpr sampler linearSample(coord::normalized, address::clamp_to_edge, filter::linear);
        fragment float4 video(Vertex in [[stage_in]], texture2d<float> y [[texture(0)]],
                              texture2d<float> uv [[texture(1)]], constant float4 &range [[buffer(0)]]) {
            float luma = (y.sample(linearSample, in.uv).r - range.x) * range.y;
            float2 chroma = (uv.sample(linearSample, in.uv).rg - 128.0/255.0) * range.z;
            return float4(luma + 1.5748 * chroma.y,
                          luma - 0.187324 * chroma.x - 0.468124 * chroma.y,
                          luma + 1.8556 * chroma.x, 1);
        }
        fragment float4 overlay(Vertex in [[stage_in]], texture2d<float> rgba [[texture(0)]],
                                constant float &alpha [[buffer(0)]]) {
            float4 color = rgba.sample(linearSample, in.uv);
            color.a *= alpha;
            return color;
        }
    );
    id<MTLLibrary> lib = [m->queue.device newLibraryWithSource:source options:nil error:NULL];
    if (!lib) return false;
    MTLRenderPipelineDescriptor *desc = [[MTLRenderPipelineDescriptor alloc] init];
    desc.vertexFunction = [[lib newFunctionWithName:@"loomVertex"] autorelease];
    desc.fragmentFunction = [[lib newFunctionWithName:@"video"] autorelease];
    MTLRenderPipelineColorAttachmentDescriptor *color = desc.colorAttachments[0];
    color.pixelFormat = MTLPixelFormatBGRA8Unorm;
    m->video = [m->queue.device newRenderPipelineStateWithDescriptor:desc error:NULL];
    color.blendingEnabled = YES;
    color.sourceRGBBlendFactor = MTLBlendFactorSourceAlpha;
    color.destinationRGBBlendFactor = MTLBlendFactorOneMinusSourceAlpha;
    color.destinationAlphaBlendFactor = MTLBlendFactorOneMinusSourceAlpha;
    desc.fragmentFunction = [[lib newFunctionWithName:@"overlay"] autorelease];
    m->overlay = [m->queue.device newRenderPipelineStateWithDescriptor:desc error:NULL];
    [desc release];
    [lib release];
    return m->video && m->overlay;
}
#undef LOOM_MSL

static loom_target_t *MetalTarget(loom_metal_t *m, unsigned w, unsigned h)
{
    if (!m->queue && !MetalPipelines(m)) {
        m->enabled = false;
        MetalTrim(m, false);
        return NULL;
    }
    for (unsigned i = 0; i < ARRAY_SIZE(m->slots); ++i) {
        loom_target_t *slot = &m->slots[i];
        if (slot == m->shown || (slot->work && slot->work.status < MTLCommandBufferStatusCompleted) ||
            (slot->surface && IOSurfaceIsInUse(slot->surface))) continue;
        if (slot->texture && slot->texture.width == w && slot->texture.height == h)
            return slot;
        MetalRelease(slot);
        slot->surface = IOSurfaceCreate((CFDictionaryRef)@{
            (id)kIOSurfaceWidth: @(w), (id)kIOSurfaceHeight: @(h),
            (id)kIOSurfaceBytesPerElement: @4, (id)kIOSurfacePixelFormat: @((uint32_t)'BGRA')
        });
        if (slot->surface) {
            MTLTextureDescriptor *desc = [MTLTextureDescriptor
                texture2DDescriptorWithPixelFormat:MTLPixelFormatBGRA8Unorm width:w height:h mipmapped:NO];
            desc.usage = MTLTextureUsageRenderTarget;
            desc.storageMode = m->queue.device.hasUnifiedMemory ? MTLStorageModeShared : MTLStorageModeManaged;
            slot->texture = [m->queue.device newTextureWithDescriptor:desc iosurface:slot->surface plane:0];
        }
        if (!slot->texture) MetalRelease(slot);
        MetalBytes(m);
        return slot->texture ? slot : NULL;
    }
    return NULL;
}

// Coordinates use VLC's top-left origin. Row zero of the target is the
// bottom of the picture because the existing CALayer flips the IOSurface.
static void MetalQuad(id<MTLRenderCommandEncoder> enc, CGRect box, CGRect uv, unsigned orientation)
{
    float v[4][4];
    for (unsigned i = 0; i < 4; ++i) {
        unsigned x = i & 1, y = i >> 1;
        unsigned u = (ORIENT_IS_SWAP(orientation) ? y : x) ^ (orientation & 1);
        unsigned t = (ORIENT_IS_SWAP(orientation) ? x : y) ^ ((orientation >> 1) & 1);
        v[i][0] = 2 * (box.origin.x + x * box.size.width) - 1;
        v[i][1] = 2 * (box.origin.y + y * box.size.height) - 1;
        v[i][2] = uv.origin.x + u * uv.size.width;
        v[i][3] = uv.origin.y + t * uv.size.height;
    }
    [enc setVertexBytes:v length:sizeof(v) atIndex:0];
    [enc drawPrimitives:MTLPrimitiveTypeTriangleStrip vertexStart:0 vertexCount:4];
}

// Match VLC's RGBA region order and straight alpha. The encoder retains
// the uploaded bitmap until the GPU is done, never the VLC subtitle.
static bool MetalCaptions(loom_metal_t *m, id<MTLRenderCommandEncoder> enc,
                          const subpicture_t *spu, CGRect box)
{
    if (!spu || !spu->p_region) return true;
    if (spu->i_original_picture_width <= 0 || spu->i_original_picture_height <= 0) return false;
    [enc setRenderPipelineState:m->overlay];
    CGFloat sx = box.size.width / spu->i_original_picture_width;
    CGFloat sy = box.size.height / spu->i_original_picture_height;
    size_t remaining = 16 * 1024 * 1024;
    unsigned count = 0;
    for (const subpicture_region_t *r = spu->p_region; r; r = r->p_next) {
        const picture_t *p = r->p_picture;
        unsigned w = r->fmt.i_visible_width, h = r->fmt.i_visible_height;
        if (++count > 32 || !p || p->i_planes != 1 || !w || !h ||
            p->format.i_chroma != VLC_CODEC_RGBA || r->fmt.i_chroma != VLC_CODEC_RGBA ||
            p->p[0].i_pixel_pitch != 4 || !p->p[0].p_pixels || p->p[0].i_pitch <= 0 ||
            p->p[0].i_lines <= 0 || r->fmt.i_x_offset || r->fmt.i_y_offset ||
            w > 8192 || h > 8192 || w > (unsigned)p->p[0].i_pitch / 4 || h > (unsigned)p->p[0].i_lines ||
            h > remaining / p->p[0].i_pitch) return false;
        size_t size = (size_t)h * p->p[0].i_pitch;
        remaining -= size;
        if (r->i_x < 0 || r->i_y < 0 ||
            (int64_t)r->i_x + w > spu->i_original_picture_width ||
            (int64_t)r->i_y + h > spu->i_original_picture_height) return false;
        MTLTextureDescriptor *desc = [MTLTextureDescriptor
            texture2DDescriptorWithPixelFormat:MTLPixelFormatRGBA8Unorm width:w height:h mipmapped:NO];
        desc.usage = MTLTextureUsageShaderRead;
        id<MTLTexture> texture = [m->queue.device newTextureWithDescriptor:desc];
        if (!texture) return false;
        [texture replaceRegion:MTLRegionMake2D(0,0,w,h) mipmapLevel:0
                     withBytes:p->p[0].p_pixels bytesPerRow:p->p[0].i_pitch];
        [enc setFragmentTexture:texture atIndex:0];
        [texture release];
        float alpha = (float)spu->i_alpha * r->i_alpha / 65025.f;
        [enc setFragmentBytes:&alpha length:sizeof(alpha) atIndex:0];
        MetalQuad(enc, CGRectMake(box.origin.x + r->i_x * sx, box.origin.y + r->i_y * sy,
                                  w * sx, h * sy), CGRectMake(0,0,1,1), ORIENT_NORMAL);
    }
    return true;
}

static bool MetalPrepare(loom_metal_t *m, const video_format_t *src, const vout_display_cfg_t *cfg,
                         picture_t *pic, subpicture_t *spu, uint64_t now)
{
    unsigned w = cfg->display.width, h = cfg->display.height;
    if (now < m->retry_after || !w || !h || (uint64_t)w*h > 4096*2160 || w > 8192 || h > 8192 ||
        src->projection_mode != PROJECTION_MODE_RECTANGULAR || (unsigned)src->orientation > 7 ||
        !src->i_visible_width || !src->i_visible_height || !src->i_sar_num || !src->i_sar_den ||
        !cfg->display.sar.num || !cfg->display.sar.den || !cfg->zoom.num || !cfg->zoom.den ||
        src->transfer != TRANSFER_FUNC_BT709 || src->space != COLOR_SPACE_BT709 ||
        src->primaries != COLOR_PRIMARIES_BT709 || !pic->b_progressive || !pic->context ||
        pic->format.i_chroma != VLC_CODEC_CVPX_NV12) return false;
    CVPixelBufferRef buffer = cvpxpic_get_ref(pic);
    if (!buffer || (CVPixelBufferGetPixelFormatType(buffer) != '420v' &&
                    CVPixelBufferGetPixelFormatType(buffer) != '420f')) return false;
    CFTypeRef matrix = CVBufferGetAttachment(buffer, kCVImageBufferYCbCrMatrixKey, NULL);
    CFTypeRef transfer = CVBufferGetAttachment(buffer, kCVImageBufferTransferFunctionKey, NULL);
    CFTypeRef primaries = CVBufferGetAttachment(buffer, kCVImageBufferColorPrimariesKey, NULL);
    if ((matrix && !CFEqual(matrix, kCVImageBufferYCbCrMatrix_ITU_R_709_2)) ||
        (transfer && !CFEqual(transfer, kCVImageBufferTransferFunction_ITU_R_709_2)) ||
        (primaries && !CFEqual(primaries, kCVImageBufferColorPrimaries_ITU_R_709_2))) return false;
    size_t bw = CVPixelBufferGetWidth(buffer), bh = CVPixelBufferGetHeight(buffer);
    if ((uint64_t)src->i_x_offset + src->i_visible_width > bw ||
        (uint64_t)src->i_y_offset + src->i_visible_height > bh ||
        !CGRectEqualToRect(CVImageBufferGetCleanRect(buffer), CGRectMake(0,0,bw,bh))) return false;
    vout_display_place_t place;
    vout_display_PlacePicture(&place, src, cfg, false);
    if (!place.width || !place.height) return false;
    m->last_use = now;
    loom_target_t *slot = MetalTarget(m, w, h);
    if (!slot) return false;
    MetalReleaseInput(slot);
    slot->input = CVPixelBufferRetain(buffer);
    for (int i = 0; i < 2; ++i) {
        CVReturn result = CVMetalTextureCacheCreateTextureFromImage(NULL, m->cache, buffer, NULL,
            i ? MTLPixelFormatRG8Unorm : MTLPixelFormatR8Unorm, CVPixelBufferGetWidthOfPlane(buffer,i),
            CVPixelBufferGetHeightOfPlane(buffer,i), i, &slot->plane[i]);
        if (result != kCVReturnSuccess || !slot->plane[i] || !CVMetalTextureGetTexture(slot->plane[i])) {
            MetalReleaseInput(slot);
            m->retry_after = now + 1000000;
            return false;
        }
    }
    id<MTLCommandBuffer> work = [m->queue commandBuffer];
    MTLRenderPassDescriptor *pass = [MTLRenderPassDescriptor renderPassDescriptor];
    pass.colorAttachments[0].texture = slot->texture;
    pass.colorAttachments[0].loadAction = MTLLoadActionClear;
    pass.colorAttachments[0].storeAction = MTLStoreActionStore;
    pass.colorAttachments[0].clearColor = MTLClearColorMake(0,0,0,1);
    id<MTLRenderCommandEncoder> enc = [work renderCommandEncoderWithDescriptor:pass];
    if (!enc) { MetalReleaseInput(slot); return false; }
    [enc setRenderPipelineState:m->video];
    for (unsigned i = 0; i < 2; i++)
        [enc setFragmentTexture:CVMetalTextureGetTexture(slot->plane[i]) atIndex:i];
    bool full = CVPixelBufferGetPixelFormatType(buffer) == '420f';
    float range[4] = {full ? 0 : 16.f/255, full ? 1 : 255.f/219, full ? 1 : 255.f/224, 0};
    [enc setFragmentBytes:range length:sizeof(range) atIndex:0];
    CGRect box = CGRectMake((double)place.x/w, (double)place.y/h, (double)place.width/w, (double)place.height/h);
    CGRect uv = CGRectMake((double)src->i_x_offset/bw, (double)src->i_y_offset/bh,
                           (double)src->i_visible_width/bw, (double)src->i_visible_height/bh);
    MetalQuad(enc, box, uv, src->orientation);
    bool complete = MetalCaptions(m, enc, spu, box);
    [enc endEncoding];
    if (!complete) { MetalReleaseInput(slot); return false; }
    slot->work = [work retain];
    m->place = place;
    m->prepared = slot;
    [work commit];
    return true;
}

static IOSurfaceRef MetalPresent(loom_metal_t *m, const video_format_t *src,
                                 const vout_display_cfg_t *cfg)
{
    loom_target_t *slot = m->prepared;
    if (!slot) return NULL;
    m->prepared = NULL;
    if (slot->work.status != MTLCommandBufferStatusCompleted) {
        // Fall back on the current frame. Avoid paying for two renderers
        // indefinitely when the GPU repeatedly misses VLC's deadline.
        if (++m->consecutive_late >= 4) {
            m->retry_after = m->last_use + 1000000;
            m->consecutive_late = 0;
        }
        atomic_fetch_add_explicit(&metal_late, 1, memory_order_relaxed);
        return NULL;
    }
    m->consecutive_late = 0;
    // Once the GPU has finished, only the IOSurface needs to stay alive.
    // In particular a paused frame must not pin a VideoToolbox source.
    MetalReleaseInput(slot);
    if (cfg->display.width != slot->texture.width || cfg->display.height != slot->texture.height)
        return NULL;
    vout_display_place_t place;
    vout_display_PlacePicture(&place, src, cfg, false);
    if (place.x != m->place.x || place.y != m->place.y ||
        place.width != m->place.width || place.height != m->place.height) return NULL;
    m->shown = slot;
    atomic_fetch_add_explicit(&metal_frames, 1, memory_order_relaxed);
    return (IOSurfaceRef)CFRetain(slot->surface);
}
