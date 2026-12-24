#pragma once
#include <stdint.h>
#include <stddef.h>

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

static void loom_shade_backdrop(uint8_t *rgba) {
    static const LoomStop horizontal[] = {
        {0,1},{.02f,.96f},{.035f,.84f},{.05f,.70f},{.065f,.57f},{.08f,.45f},
        {.10f,.34f},{.12f,.25f},{.145f,.18f},{.17f,.125f},{.20f,.08f},{.26f,.03f},
        {.38f,0},{.60f,0},{.64f,.03f},{.69f,.08f},{.74f,.16f},{.80f,.28f},
        {.86f,.42f},{.91f,.58f},{.95f,.74f},{.98f,.88f},{1,1}
    };
    static const LoomStop bottom[] = {
        {0,1},{.05f,.90f},{.10f,.74f},{.16f,.54f},{.22f,.36f},
        {.28f,.22f},{.34f,.11f},{.40f,.04f},{.46f,0}
    };
    static const LoomStop ground[] = {{0,.75f},{.30f,.68f},{.48f,.48f},{.75f,0}};
    static const LoomStop vertical[] = {{0,0},{.12f,.65f},{.32f,1},{.55f,.96f},{.78f,0}};
    static const unsigned background[] = {5,6,8};
    float edge[1280], copy[1280];
#define SAMPLE(stops,t) loom_opacity(stops, sizeof(stops)/sizeof(LoomStop), t)
    for (unsigned x = 0; x < 1280; ++x) {
        edge[x] = 1 - SAMPLE(horizontal, x/1279.f);
        copy[x] = SAMPLE(ground, x/1279.f);
    }
    for (unsigned y = 0; y < 720; ++y) {
        float t = (719-y)/719.f;
        float lower = 1 - SAMPLE(bottom,t);
        float caption = SAMPLE(vertical,t);
        for (unsigned x = 0; x < 1280; ++x, rgba += 4) {
            unsigned weight = (unsigned)(256.f * edge[x] * lower * (1 - caption * copy[x]));
            for (unsigned k = 0; k < 3; k++)
                rgba[k] = (uint8_t)((rgba[k]*weight + background[k]*(256-weight)) >> 8);
            rgba[3] = 255;
        }
    }
#undef SAMPLE
}
