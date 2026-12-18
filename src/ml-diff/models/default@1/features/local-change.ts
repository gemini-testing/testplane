import { RGBA_CHANNELS as PIXEL_BYTES } from "../../../../constants/png";
import { MIN_CHANNEL_DELTA } from "./constants";

import type { Screenshot } from "../../../types";

// A small coherent edit can be hidden under larger responses in a different
// part of a photo. Check for local evidence before accepting resampling.
const { abs, min, max } = Math;
const TILE_SIZE = 8;

// Stroke deltas use the signed RGB sum per pixel. Tile errors sum absolute channel deltas.
const STROKE = { minCenterDelta: 150, minDiagonalDelta: 108, minDiagonals: 3 } as const;
const COLOR = { minChannelDelta: 2, minPixels: 50, minError: 750 } as const;
const SHIFT = { minPixels: 12, minError: 215, maxErrorRatio: 0.45 } as const;

export function detectLocalChange(
    ref: Screenshot,
    act: Screenshot,
): "isolated-stroke" | "stroke" | "local-color" | "local-shift" | null {
    const { width: w, height: h, data: a } = ref,
        b = act.data,
        stride = PIXEL_BYTES * w;

    if (isolatedInk(a, b, w, h)) {
        return "isolated-stroke";
    }

    for (let top = 1; top < h - 1; top += TILE_SIZE) {
        for (let left = 1; left < w - 1; left += TILE_SIZE) {
            const bottom = min(h - 1, top + TILE_SIZE),
                right = min(w - 1, left + TILE_SIZE);

            let plus = 0,
                minus = 0,
                count = 0,
                here = 0,
                l = 0,
                r = 0,
                d = 0,
                u = 0;

            for (let y = top; y < bottom; y++) {
                for (let x = left, i = y * stride + left * PIXEL_BYTES; x < right; x++, i += PIXEL_BYTES) {
                    const dr = b[i] - a[i],
                        dg = b[i + 1] - a[i + 1],
                        db = b[i + 2] - a[i + 2];

                    const peak = max(abs(dr), abs(dg), abs(db));

                    if (peak < MIN_CHANNEL_DELTA) {
                        continue;
                    }

                    if (min(dr, dg, db) >= COLOR.minChannelDelta) {
                        plus++;
                    }

                    if (max(dr, dg, db) <= -COLOR.minChannelDelta) {
                        minus++;
                    }

                    count++;
                    here += abs(dr) + abs(dg) + abs(db);

                    for (let j = i; j < i + 3; j++) {
                        l += abs(b[j] - a[j - PIXEL_BYTES]);
                        r += abs(b[j] - a[j + PIXEL_BYTES]);
                        d += abs(b[j] - a[j + stride]);
                        u += abs(b[j] - a[j - stride]);
                    }

                    if (abs(dr + dg + db) >= STROKE.minCenterDelta) {
                        const sign = dr + dg + db > 0 ? 1 : -1;
                        let diagonals = 0;

                        for (let j = i - stride; j <= i + stride; j += stride * 2) {
                            for (let k = j - PIXEL_BYTES; k <= j + PIXEL_BYTES; k += 2 * PIXEL_BYTES) {
                                const delta = b[k] + b[k + 1] + b[k + 2] - a[k] - a[k + 1] - a[k + 2];

                                if (sign * delta >= STROKE.minDiagonalDelta) {
                                    diagonals++;
                                }
                            }
                        }

                        if (diagonals >= STROKE.minDiagonals) {
                            return "stroke";
                        }
                    }
                }
            }

            if (max(plus, minus) >= COLOR.minPixels && here >= COLOR.minError) {
                return "local-color";
            }

            // Compare the best one-pixel translation with the original tile error.
            if (count >= SHIFT.minPixels && here >= SHIFT.minError && min(l, r, d, u) < SHIFT.maxErrorRatio * here) {
                return "local-shift";
            }
        }
    }

    return null;
}

// Unchanged rows or columns separate a digit or icon from nearby resampling noise.
// A band can contain many weak changes, but only high-contrast pixels count as ink.
const BAND = { minDelta: 2, inkDelta: 24, maxPixels: 256, minInkPixels: 4 } as const;

function isolatedInk(a: Buffer, b: Buffer, w: number, h: number): boolean {
    const cols = new Uint32Array(w * 2);
    let count = 0,
        ink = 0;

    for (let y = 0; y <= h; y++) {
        let active = false;

        if (y < h) {
            for (let x = 0, i = y * w * PIXEL_BYTES; x < w; x++, i += PIXEL_BYTES) {
                const d = max(abs(b[i] - a[i]), abs(b[i + 1] - a[i + 1]), abs(b[i + 2] - a[i + 2]));

                if (d < BAND.minDelta) {
                    continue;
                }

                count++;
                cols[2 * x]++;
                active = true;

                if (d >= BAND.inkDelta) {
                    ink++;
                    cols[2 * x + 1]++;
                }
            }
        }

        if (!active) {
            if (count <= BAND.maxPixels && ink >= BAND.minInkPixels) {
                return true;
            }

            count = ink = 0;
        }
    }

    for (let x = 0; x <= w; x++) {
        if (x === w || !cols[2 * x]) {
            if (count <= BAND.maxPixels && ink >= BAND.minInkPixels) {
                return true;
            }

            count = ink = 0;
        } else {
            count += cols[2 * x];
            ink += cols[2 * x + 1];
        }
    }

    return false;
}
