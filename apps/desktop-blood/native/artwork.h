#pragma once
#include <stdint.h>
#include <stddef.h>
#include <stdlib.h>
#include <math.h>

// Poster, landscape, Home backdrop, portrait, detail backdrop and transparent title logo.
enum { HeroWidth = 1200, HomeHeight = 684, DetailHeight = 600 };
static const struct { size_t width, height; } loom_art_sizes[] = {
    {320,480}, {480,270}, {HeroWidth,HomeHeight}, {128,128}, {HeroWidth,DetailHeight}, {672,216}
};

// Preserve the six original texture identifiers. Only backdrops carry an
// optional display aspect ratio (width / height in thousandths). Older
// callers omit it and the upload dimensions remain the crop target.
static int loom_art_request(uint64_t mode, uint64_t *kind, uint64_t *ratio) {
    *kind = mode & 255;
    *ratio = mode >> 8;
    if (*kind >= sizeof(loom_art_sizes)/sizeof(loom_art_sizes[0])) return 0;
    return !*ratio || ((*kind == 2 || *kind == 4) && *ratio >= 500 && *ratio <= 8000);
}

// Normalized opacity stops from the desktop's .loom-modern-hero-vignette.
// Apply once on image upload so resizing and scrolling do not redo the blend.
typedef struct { float position, opacity; } LoomStop;
static float loom_opacity(const LoomStop *stops, size_t length, float at) {
    for (size_t i = 1; i < length; ++i) {
        if (at > stops[i].position) continue;
        const LoomStop a = stops[i-1], b = stops[i];
        return a.opacity + (b.opacity-a.opacity) * (at-a.position)/(b.position-a.position);
    }
    return stops[length-1].opacity;
}

// A separable Gaussian on a quarter-size image approximates CSS blur(15px).
// Both hosts supply top-down RGBA. Only the lower part needs a blur, plus
// enough rows above it for the filter to sample past the mask.
enum { FrostWidth = HeroWidth / 4, FrostHeight = 112 };
typedef struct { float rgb[3]; } LoomSample;
typedef LoomSample LoomBlur[FrostHeight][FrostWidth];

static void loom_blur_pass(const LoomBlur src, LoomBlur dst, int horizontal) {
    // Normalized Gaussian weights, sigma 3.7 texels, truncated at 3 sigma.
    static const float kernel[] = {
        .10801921f,.10414520f,.09333704f,.07775804f,.06021617f,.04334684f,
        .02900536f,.01804163f,.01043157f,.00560660f,.00280109f,.00130086f
    };
    for (int y = 0; y < FrostHeight; ++y) {
        for (int x = 0; x < FrostWidth; ++x) {
            LoomSample value = {0};
            for (int i = -11; i <= 11; ++i) {
                int px = horizontal ? x+i : x;
                int py = horizontal ? y : y+i;
                if (px < 0) px = 0;
                if (py < 0) py = 0;
                if (px >= FrostWidth) px = FrostWidth-1;
                if (py >= FrostHeight) py = FrostHeight-1;
                for (int k = 0; k < 3; ++k)
                    value.rgb[k] += src[py][px].rgb[k] * kernel[abs(i)];
            }
            dst[y][x] = value;
        }
    }
}

static void loom_blur_ground(const uint8_t *rgba, LoomBlur pixels, LoomBlur scratch) {
    for (int y = 0; y < FrostHeight; ++y) {
        for (int x = 0; x < FrostWidth; ++x) {
            unsigned total[3] = {0};
            const uint8_t *p = rgba + (y * HeroWidth + x) * 16;
            for (int j = 0; j < 4; ++j)
                for (int i = 0; i < 4; ++i)
                    for (int k = 0; k < 3; ++k)
                        total[k] += p[(j*HeroWidth+i)*4+k];
            for (int k = 0; k < 3; ++k) pixels[y][x].rgb[k] = total[k] / 16.f;
        }
    }
    loom_blur_pass(pixels, scratch, 1);
    loom_blur_pass(scratch, pixels, 0);
}

static void loom_shade_backdrop(uint8_t *rgba, int detail) {
    static const LoomStop horizontal[] = {
        {0,1},{.02f,.96f},{.035f,.84f},{.05f,.70f},{.065f,.57f},{.08f,.45f},
        {.10f,.34f},{.12f,.25f},{.145f,.18f},{.17f,.125f},{.20f,.08f},{.23f,.048f},
        {.265f,.026f},{.30f,.011f},{.34f,.003f},
        {.38f,0},{.60f,0},{.64f,.03f},{.69f,.08f},{.74f,.16f},{.80f,.28f},
        {.86f,.42f},{.91f,.58f},{.95f,.74f},{.98f,.88f},{1,1}
    };
    static const LoomStop bottom[] = {
        {0,1},{.05f,.90f},{.10f,.74f},{.16f,.54f},{.22f,.36f},
        {.28f,.22f},{.34f,.11f},{.40f,.04f},{.46f,0}
    };
    static const LoomStop right[] = {
        {0,0},{.32f,.14f},{.56f,.42f},{.76f,.72f},{.90f,.91f},{.918f,1}
    };
    // The detail cover has symmetric edges and two vertical fades. The
    // second fade is confined to the body frame where it overlaps the cover.
    static const LoomStop detail_edge[] = {
        {0,1},{.02f,.74f},{.045f,.52f},{.07f,.36f},{.095f,.25f},{.12f,.17f},
        {.15f,.11f},{.18f,.065f},{.215f,.034f},{.25f,.012f},{.28f,0}
    };
    static const LoomStop detail_fade[] = {
        {0,.04f},{.40f,0},{.52f,.013f},{.57f,.047f},{.62f,.102f},{.66f,.175f},
        {.70f,.268f},{.74f,.379f},{.78f,.508f},{.81f,.54f},{.89f,.68f},{1,.78f}
    };
    static const LoomStop overlap[] = {
        {0,0},{.16f,.013f},{.27f,.047f},{.38f,.102f},{.48f,.175f},{.58f,.268f},
        {.67f,.379f},{.76f,.508f},{.85f,.654f},{.93f,.819f},{1,1}
    };
    static const LoomStop ground[] = {
        {0,1},{.24f,.92f},{.40f,.76f},{.53f,.56f},{.64f,.36f},
        {.74f,.19f},{.83f,.08f},{.91f,.02f},{.97f,0}
    };
    static const unsigned background[] = {5,6,8};
    const int rows = detail ? DetailHeight : HomeHeight;
    float edge[HeroWidth];
#define SAMPLE(stops,t) loom_opacity(stops, sizeof(stops)/sizeof(LoomStop), t)
    for (int x = 0; x < HeroWidth; ++x) {
        if (detail) {
            int distance = x < HeroWidth/2 ? x : HeroWidth-1-x;
            edge[x] = 1 - SAMPLE(detail_edge, distance/(HeroWidth-1.f));
        } else {
            // The Home vignette bleeds 16px past the cover on both sides.
            edge[x] = 1 - SAMPLE(horizontal, (x+16)/(HeroWidth+31.f));
            if (x >= HeroWidth-180) edge[x] *= 1 - SAMPLE(right, (x-HeroWidth+180)/196.f);
        }
    }
    for (int y = 0; y < rows; ++y) {
        const float at = y / (rows-1.f);
        const float lower = detail ? 1 : 1 - SAMPLE(bottom, 1-at);
        const int to_bottom = rows-1-y;
        const float fade = detail ? 1 - SAMPLE(detail_fade, at) : 1;
        const float body = detail && to_bottom < 179 ? 1 - SAMPLE(overlap, 1-to_bottom/179.f) : 1;
        uint8_t *p = rgba + y*HeroWidth*4;
        for (int x = 0; x < HeroWidth; ++x, p += 4) {
            // Detail fades to the black canvas over the page-colour edges.
            const float canvas = fade * (x >= 67 && x < HeroWidth-67 ? body : 1);
            const float image = edge[x] * lower;
            for (int k = 0; k < 3; ++k)
                p[k] = (uint8_t)((p[k]*image + background[k]*(1-image))*canvas + .5f);
            p[3] = 255;
        }
    }

    // Measured CSS anchor bounds, including 5rem horizontal and 1rem vertical
    // reach. The radial gradient starts at the page edge, 80px before the art.
    const int width = detail ? 959 : 1153;
    const int height = detail ? 175 : 358;
    LoomBlur *blur = malloc(2 * sizeof(LoomBlur));
    if (blur) loom_blur_ground(rgba + (rows-FrostHeight*4)*HeroWidth*4, blur[0], blur[1]);
    for (int y = rows-height; y < rows; ++y) {
        const float dy = (rows-1-y) / (1.16f * height);
        const float v = FrostHeight - (rows-y)/4.f - .375f;
        const int y0 = (int)v, y1 = y0 < FrostHeight-1 ? y0+1 : y0;
        const float fy = v-y0;
        for (int x = 0; x < width-80; ++x) {
            const float dx = (x + 80 - .26f*width) / (.88f * width);
            const float mix = SAMPLE(ground, sqrtf(dx*dx + dy*dy));
            if (mix <= 0) continue;
            const float u = x < 2 ? 0 : x/4.f - .375f;
            const int x0 = (int)u;
            const float fx = u-x0;
            uint8_t *p = rgba + (y*HeroWidth+x)*4;
            for (int k = 0; k < 3; ++k) {
                float frost = p[k];
                if (blur) {
                    const LoomSample *a = &blur[0][y0][x0], *b = &blur[0][y1][x0];
                    const float top = a[0].rgb[k]*(1-fx) + a[1].rgb[k]*fx;
                    const float below = b[0].rgb[k]*(1-fx) + b[1].rgb[k]*fx;
                    frost = top*(1-fy) + below*fy;
                }
                // The same mask controls both the filter and 56% black tint.
                p[k] = (uint8_t)(p[k]*(1-mix) + frost*.44f*mix + .5f);
            }
        }
    }
    free(blur);
#undef SAMPLE
}
