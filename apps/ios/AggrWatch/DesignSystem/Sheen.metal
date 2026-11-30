#include <metal_stdlib>
using namespace metal;

// A soft light passing over a glossy, slightly bevelled chip. Ported from the copy-code
// highlight on superlogical.com/rex/docs (WebGL), constants included, so the browser's
// address capsule, a starred token logo and that effect all read the same. Drive it from
// `SheenSweep` (Swift), which owns the timing.
//
// `position` is in points with the origin at the top-left of the block. `pixel` is one
// device pixel in points, which keeps the hairline and the edge anti-aliasing pixel-sized
// instead of point-sized. Output is premultiplied, like the source.
//
// Tunables (the source's `e` object): maxPop/maxShift drive the source's scale pop, which
// is not ported; everything else is folded into the shader below.
constant float slant = 0.358;
constant float spanScale = 0.054;
constant float coreWidth = 1.595;
constant float bloomWidth = 5.573;
constant float rimLobeWidth = 10.133;
constant float coreStrength = 0.3;
constant float bloomStrength = 0.175;
constant float rimStrength = 1.016;
constant float rimGlowWidth = 0.133;
constant float rimHairline = 0.625;
constant float rimTopBias = 0.331;
constant float largeDimming = 0.35;
constant float lightFillBoost = 1.883;
constant float flankDeepening = 0.513;
constant float smallLines = 10.0;
constant float largeLines = 70.0;

[[ stitchable ]] half4 sheenSweep(
    float2 position,
    half4 source,
    float2 size,
    float line,
    float radius,
    float pixel,
    float sheen,
    float light_fill,
    half4 tint
) {
    if (sheen < 0.0) { return half4(0.0); }

    // The block: how far this pixel is outside its rounded edge, negative inside.
    float2 from_center = position - size * 0.5;
    float2 corner = abs(from_center) - (size * 0.5 - radius);
    float outside = length(max(corner, 0.0)) + min(max(corner.x, corner.y), 0.0) - radius;
    float coverage = clamp(0.5 - outside / pixel, 0.0, 1.0);

    // The highlight models a soft light passing over a glossy surface rather than a drawn
    // stripe: a slanted Gaussian core inside a wide bloom, with no hard edge anywhere. It
    // leans like "/", so lower rows see it further left and the diagonal grows with x and y.
    float diagonal = position.x + position.y * slant;
    float span = size.x + size.y * slant;

    // Widths follow the block, not just the font. The sweep always takes the same time, so
    // a highlight sized only from the line height would be a thin line racing across a
    // large block.
    float unit = max(line, span * spanScale);
    float core_width = max(unit * coreWidth, pixel);
    float bloom_width = max(unit * bloomWidth, pixel);
    float rim_width = max(unit * rimLobeWidth, pixel);

    // Travel from fully before the block to fully past it, measured by the widest lobe so
    // nothing pops in or out at either end.
    float reach = max(rim_width, bloom_width) * 1.5;
    float offset = diagonal - mix(-reach, span + reach, sheen);

    // The light also fades in and out over the sweep, so a small block, which the
    // highlight crosses in a few frames, still breathes.
    float envelope = smoothstep(0.0, 0.2, sheen) * (1.0 - smoothstep(0.8, 1.0, sheen));

    // A highlight crossing a large block lights far more of the page at once, so it fades
    // towards the dimming floor as the block grows. Edges keep their full light.
    float calm = mix(1.0, largeDimming, smoothstep(smallLines, largeLines, (span + size.y * 2.0) / line));
    float core = exp(-pow(offset / core_width, 2.0)) * envelope * calm;
    float bloom = exp(-pow(offset / bloom_width, 2.0)) * envelope * calm;
    float rim = exp(-pow(offset / rim_width, 2.0)) * envelope;

    // The block is a glossy, slightly bevelled chip lit from above: edges facing up catch
    // the most light and edges facing down the least. The lit edge is a crisp hairline
    // right at the edge and a softer falloff inside it.
    float depth = max(-outside, 0.0);
    float2 normal = corner.x > 0.0 && corner.y > 0.0
        ? normalize(corner) * sign(from_center)
        : (corner.x > corner.y ? float2(sign(from_center.x), 0.0) : float2(0.0, sign(from_center.y)));
    float facing = (1.0 - rimTopBias) - rimTopBias * normal.y;
    float hairline_width = max(line * 0.035, pixel);
    float glow_width = max(line * rimGlowWidth, pixel);
    float edge = facing * mix(exp(-depth / glow_width),
                              exp(-depth * depth / (hairline_width * hairline_width)), rimHairline);

    // The surface lifts gently under the highlight while its edges catch far more of it,
    // which is what makes the block read as glossy.
    float edge_light = edge * rimStrength * (rim * 0.55 + bloom * 0.45);
    float amount = core * coreStrength + bloom * bloomStrength + edge_light;

    if (light_fill > 0.5) {
        // A light fill has no headroom for light, so the highlight shows by contrast: its
        // flanks deepen towards the tint while the core stays clean. Multiplied into the
        // capsule (blend mode set by the view), which leaves dark text dark.
        float flank = max(bloom - core, 0.0);
        float deepen = clamp(flank * flankDeepening * light_fill + edge_light, 0.0, 1.0);
        half3 rgb = mix(half3(1.0), tint.rgb, half(deepen));
        return half4(rgb, 1.0) * half(coverage);
    }

    // White laid over the block at this alpha is a screen blend, which brightens without
    // clipping and keeps the hue of what it lights.
    amount = clamp(amount * (1.0 + light_fill * lightFillBoost), 0.0, 1.0);
    return half4(half(amount * coverage));
}
