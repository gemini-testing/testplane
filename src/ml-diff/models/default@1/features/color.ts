import { RGBA_CHANNELS as PIXEL_BYTES } from "../../../../constants/png";
import { MIN_CHANNEL_DELTA } from "./constants";
import { lumaDelta } from "./channels";

import type { Screenshot } from "../../../types";

// A color filter can be a subtle but coherent change to an entire icon.
// Accumulate local votes for multiplicative intensity and chroma changes.
// A brightness vote requires agreement across all three color channels.
// A saturation change also needs to preserve luminance.
const { abs, round, min, max } = Math;
const TILE_SIZE = 24;
const STROKE_RADIUS = 5;
const BACKGROUND_RADIUS = 10;
const CONTRAST = { ink: 36, stroke: 48, strong: 80 } as const;

// Uniform changes can be weak if enough of the tile changes in the same direction.
const UNIFORM = { minRatio: 0.03, minPixels: 320 } as const;
const MIN_FILTER_DELTA = 5;
const MAX_CHANNEL_ERROR = 2.1;
const MAX_LUMA_DRIFT = 430 / 256; // The original cutoff used fixed-point luma.
const BRIGHTNESS = { minIntensity: 36, minRatio: 0.055, maxRatio: 0.98, binsPerUnit: 50 } as const;
const SATURATION = { minChroma: 10, minSpread: 6, minRatio: 0.08, maxRatio: 1.01, binsPerUnit: 25 } as const;

// Count matching votes per tile. Strong chroma changes can accumulate across the screenshot.
const BRIGHTNESS_VOTES = { perBin: 192, threeBands: 96 } as const;
const SATURATION_VOTES = { clipped: 128, perBin: 10, strongSpread: 24, global: 3 } as const;

// Brightness and saturation votes occupy separate halves of the same histogram.
const HISTOGRAM_SIZE = 200;
const BRIGHTNESS_CENTER = HISTOGRAM_SIZE / 4;
const SATURATION_CENTER = 3 * BRIGHTNESS_CENTER;

export function detectColorChange(ref: Screenshot, act: Screenshot): "glyph" | "saturation" | "brightness" | null {
    const { width: w, height: h, data: a } = ref,
        b = act.data;
    const hist = new Uint16Array(HISTOGRAM_SIZE),
        spread = new Uint32Array(HISTOGRAM_SIZE);
    let chromaVotes = 0;

    for (let cy = 0; cy < h; cy += TILE_SIZE) {
        for (let cx = 0; cx < w; cx += TILE_SIZE) {
            let sat = 0,
                clipped = 0,
                dim = 0,
                light = 0;

            hist.fill(0);
            spread.fill(0);
            const xEnd = min(w, cx + TILE_SIZE),
                yEnd = min(h, cy + TILE_SIZE);

            for (let y = cy; y < yEnd; y++) {
                for (let x = cx, i = PIXEL_BYTES * (y * w + cx); x < xEnd; x++, i += PIXEL_BYTES) {
                    const r = a[i],
                        g = a[i + 1],
                        z = a[i + 2];
                    const dr = b[i] - r,
                        dg = b[i + 1] - g,
                        dz = b[i + 2] - z;
                    const peak = max(abs(dr), abs(dg), abs(dz));

                    if (peak < MIN_CHANNEL_DELTA) {
                        continue;
                    }

                    if (peak >= CONTRAST.stroke && hasStroke(a, b, x, y, w, h, peak)) {
                        return "glyph";
                    }

                    const intensity = r + g + z;

                    // Large dark surfaces can change by only three or four levels.
                    // Preserve small uniform shifts on bright backgrounds.
                    if (
                        dr + dg + dz < -UNIFORM.minRatio * intensity &&
                        max(dr, dg, dz) <= -MIN_CHANNEL_DELTA &&
                        ++dim >= UNIFORM.minPixels
                    ) {
                        return "brightness";
                    }

                    if (
                        dr + dg + dz > UNIFORM.minRatio * intensity &&
                        min(dr, dg, dz) >= MIN_CHANNEL_DELTA &&
                        ++light >= UNIFORM.minPixels
                    ) {
                        return "brightness";
                    }

                    if (peak < MIN_FILTER_DELTA) {
                        continue;
                    }

                    const ratio = (dr + dg + dz) / intensity;

                    if (
                        intensity >= BRIGHTNESS.minIntensity &&
                        abs(ratio) > BRIGHTNESS.minRatio &&
                        abs(ratio) < BRIGHTNESS.maxRatio &&
                        max(abs(dr - r * ratio), abs(dg - g * ratio), abs(dz - z * ratio)) < MAX_CHANNEL_ERROR
                    ) {
                        const k = round(ratio * BRIGHTNESS.binsPerUnit) + BRIGHTNESS_CENTER;

                        for (let j = k; j <= k + 1; j++) {
                            const votes = ++hist[j];

                            // Track 32-level intensity bands in a bit mask. Clearing the lowest
                            // bit twice tests for votes from at least three distinct bands.
                            /* eslint-disable no-bitwise */
                            spread[j] |= 1 << (intensity >> 5);

                            if (votes >= BRIGHTNESS_VOTES.perBin) {
                                return "brightness";
                            }

                            if (votes >= BRIGHTNESS_VOTES.threeBands) {
                                const bits = spread[j] & (spread[j] - 1);

                                if (bits & (bits - 1)) {
                                    return "brightness";
                                }
                            }
                            /* eslint-enable no-bitwise */
                        }
                    }

                    const c = max(r, g, z) - min(r, g, z);

                    if (c < SATURATION.minChroma || max(dr, dg, dz) - min(dr, dg, dz) < SATURATION.minSpread) {
                        continue;
                    }

                    // Saturation can clip one channel at a gamut boundary. In that case
                    // the other channels move away from gray while luminance drifts.
                    if (
                        (r === 255 && dr === 0 && dg <= -MIN_FILTER_DELTA && dz <= -MIN_FILTER_DELTA) ||
                        (g === 255 && dg === 0 && dr <= -MIN_FILTER_DELTA && dz <= -MIN_FILTER_DELTA) ||
                        (z === 255 && dz === 0 && dr <= -MIN_FILTER_DELTA && dg <= -MIN_FILTER_DELTA) ||
                        (r === 0 && dr === 0 && dg >= MIN_FILTER_DELTA && dz >= MIN_FILTER_DELTA) ||
                        (g === 0 && dg === 0 && dr >= MIN_FILTER_DELTA && dz >= MIN_FILTER_DELTA) ||
                        (z === 0 && dz === 0 && dr >= MIN_FILTER_DELTA && dg >= MIN_FILTER_DELTA)
                    ) {
                        if (++clipped >= SATURATION_VOTES.clipped) {
                            return "saturation";
                        }
                    }

                    if (lumaDelta(dr, dg, dz) > MAX_LUMA_DRIFT) {
                        continue;
                    }

                    const alpha = (max(b[i], b[i + 1], b[i + 2]) - min(b[i], b[i + 1], b[i + 2]) - c) / c;

                    if (
                        abs(alpha) > SATURATION.minRatio &&
                        abs(alpha) <= SATURATION.maxRatio &&
                        max(
                            abs(dr - dg - (r - g) * alpha),
                            abs(dg - dz - (g - z) * alpha),
                            abs(dr - dz - (r - z) * alpha),
                        ) < MAX_CHANNEL_ERROR
                    ) {
                        if (
                            max(dr, dg, dz) - min(dr, dg, dz) >= SATURATION_VOTES.strongSpread &&
                            ++chromaVotes >= SATURATION_VOTES.global
                        ) {
                            return "saturation";
                        }

                        const k = round(alpha * SATURATION.binsPerUnit) + SATURATION_CENTER;

                        sat = max(sat, ++hist[k], ++hist[k + 1]);
                    }
                }
            }

            if (sat >= SATURATION_VOTES.perBin) {
                return "saturation";
            }
        }
    }

    return null;
}

// Count contrast and unchanged pixels in the same 11×11 neighborhood.
const STROKE = { minCenter: 88, minPixels: 5, minStrong: 3, minBackground: 60 } as const;
const THIN_STROKE = { minInk: 4, minPeak: 112, minBackground: 76 } as const;
const SMALL_GLYPH = { minContrastPerSign: 80, minBackground: 75, ringDelta: 4 } as const;

function hasStroke(a: Buffer, b: Buffer, x: number, y: number, w: number, h: number, center: number): boolean {
    let ink = 0,
        strokes = 0,
        background = 0,
        strong = 0,
        added = 0,
        removed = 0,
        peak = 0;

    for (let v = max(0, y - STROKE_RADIUS); v <= min(h - 1, y + STROKE_RADIUS); v++) {
        for (
            let u = max(0, x - STROKE_RADIUS), i = PIXEL_BYTES * (v * w + u);
            u <= min(w - 1, x + STROKE_RADIUS);
            u++, i += PIXEL_BYTES
        ) {
            const r = b[i] - a[i],
                g = b[i + 1] - a[i + 1],
                z = b[i + 2] - a[i + 2];

            if (r === 0 && g === 0 && z === 0) {
                background++;
                continue;
            }

            // Colored badges can change just one channel strongly.
            const contrast = max(abs(r), abs(g), abs(z));

            if (r + g + z > 0) {
                added += contrast;
            } else {
                removed += contrast;
            }

            peak = max(peak, contrast);
            if (contrast >= CONTRAST.strong) {
                strong++;
            }

            if (contrast >= CONTRAST.stroke) {
                strokes++;
            }

            if (contrast >= CONTRAST.ink) {
                ink++;
            }
        }
    }

    // Thin digits can have only one or two extremely dark pixels. Permit
    // weaker stroke evidence only on a mostly unchanged surface.
    if (
        center >= STROKE.minCenter &&
        ((strokes >= STROKE.minPixels && strong >= STROKE.minStrong && background >= STROKE.minBackground) ||
            (ink >= THIN_STROKE.minInk && peak >= THIN_STROKE.minPeak && background >= THIN_STROKE.minBackground))
    ) {
        return true;
    }

    // Very small glyphs can have almost no full-coverage pixels. Demand a
    // quiet ring around a compact group instead of strong individual strokes.
    if (
        center < peak ||
        min(added, removed) < SMALL_GLYPH.minContrastPerSign ||
        background < SMALL_GLYPH.minBackground
    ) {
        return false;
    }

    for (let v = max(0, y - BACKGROUND_RADIUS); v <= min(h - 1, y + BACKGROUND_RADIUS); v++) {
        for (
            let u = max(0, x - BACKGROUND_RADIUS), i = PIXEL_BYTES * (v * w + u);
            u <= min(w - 1, x + BACKGROUND_RADIUS);
            u++, i += PIXEL_BYTES
        ) {
            if (abs(u - x) <= STROKE_RADIUS && abs(v - y) <= STROKE_RADIUS) {
                continue;
            }

            if (max(abs(b[i] - a[i]), abs(b[i + 1] - a[i + 1]), abs(b[i + 2] - a[i + 2])) >= SMALL_GLYPH.ringDelta) {
                return false;
            }
        }
    }

    return true;
}
