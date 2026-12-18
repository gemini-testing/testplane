import { RGBA_CHANNELS as PIXEL_BYTES } from "../../../../constants/png";
import type { Screenshot } from "../../../types";

const { abs, min, max } = Math;

// A vote counts a strong change that vanishes completely after the shift.
const MIN_STRONG_DELTA = 28;
const MIN_ALIGNED_PIXELS = 28;

// Grow from a clear residual into its faint, anti-aliased edges.
const MIN_SEED_DELTA = 36;
const MAX_NOISE_DELTA = 1;
const MIN_STRONG_PIXELS = 5;
const MIN_RESIDUAL_MASS = 420;
const MIN_OVERLAP_MASS = 280;
const MIN_PEAK_DELTA = 115;
const MAX_STROKE_SPAN = 22;

const CONTEXT_X = 15;
const CONTEXT_Y = 3;
const MAX_CONTEXT_DELTA = 8;
const LINE_END = { minSide: 36, minInterior: 3, minStrong: 8, minOverlapFraction: 0.4 } as const;
const LINE_MIDDLE = { minPerSide: 12, maxUnexplained: 3, minOverlapFraction: 0.25 } as const;

// A one-pixel baseline change may move every letter in a line. Test for
// residual strokes inside an otherwise precisely translated text run.
export function hasTranslatedStroke(reference: Screenshot, actual: Screenshot): boolean {
    const { width: w, height: h, data: a } = reference,
        b = actual.data;

    const pixelCount = w * h;
    const originalDelta = new Uint8Array(pixelCount),
        residual = new Uint8Array(pixelCount),
        queue = new Int32Array(pixelCount);

    const shifts = [-w, w, -1, 1],
        votes = new Int32Array(shifts.length);

    for (let y = 1; y < h - 1; y++) {
        for (let x = 1, j = y * w + 1; x < w - 1; x++, j++) {
            const i = j * PIXEL_BYTES;

            originalDelta[j] = max(abs(a[i] - b[i]), abs(a[i + 1] - b[i + 1]), abs(a[i + 2] - b[i + 2]));

            if (originalDelta[j] < MIN_STRONG_DELTA) {
                continue;
            }

            for (let k = 0; k < shifts.length; k++) {
                const u = i + PIXEL_BYTES * shifts[k];

                if (a[i] === b[u] && a[i + 1] === b[u + 1] && a[i + 2] === b[u + 2]) {
                    votes[k]++;
                }
            }
        }
    }

    for (let k = 0; k < shifts.length; k++) {
        if (votes[k] < MIN_ALIGNED_PIXELS) {
            continue;
        }

        const delta = shifts[k] * PIXEL_BYTES;

        for (let y = 1; y < h - 1; y++) {
            for (let j = y * w + 1; j < y * w + w - 1; j++) {
                const i = j * PIXEL_BYTES,
                    u = i + delta;

                residual[j] = max(abs(a[i] - b[u]), abs(a[i + 1] - b[u + 1]), abs(a[i + 2] - b[u + 2]));
            }
        }

        for (let i = w + 1; i < pixelCount - w; i++) {
            if (residual[i] < MIN_SEED_DELTA) {
                continue;
            }

            let minX = w,
                maxX = 0,
                minY = h,
                maxY = 0,
                mass = 0,
                overlap = 0,
                strongPixels = 0,
                peak = 0,
                size = 1;

            queue[0] = i;
            residual[i] = 0;

            for (let p = 0; p < size; p++) {
                const j = queue[p],
                    at = PIXEL_BYTES * j,
                    target = at + delta;

                const c = max(abs(a[at] - b[target]), abs(a[at + 1] - b[target + 1]), abs(a[at + 2] - b[target + 2]));
                const x = j % w,
                    y = Math.floor(j / w);

                minX = min(x, minX);
                maxX = max(x, maxX);
                minY = min(y, minY);
                maxY = max(y, maxY);

                // Overlap counts only the contrast present both before and after alignment.
                mass += c;
                overlap += min(c, originalDelta[j]);
                peak = max(peak, c);
                strongPixels += Number(c >= MIN_STRONG_DELTA);

                for (let o = j - w; o <= j + w; o += w) {
                    for (let u = o - 1; u <= o + 1; u++) {
                        if (residual[u] > MAX_NOISE_DELTA) {
                            residual[u] = 0;
                            queue[size++] = u;
                        }
                    }
                }
            }

            if (
                strongPixels < MIN_STRONG_PIXELS ||
                mass < MIN_RESIDUAL_MASS ||
                overlap < MIN_OVERLAP_MASS ||
                peak < MIN_PEAK_DELTA ||
                max(maxY - minY, maxX - minX) > MAX_STROKE_SPAN ||
                min(maxY - minY, maxX - minX) < 1
            ) {
                continue;
            }

            let aligned = 0,
                alignedLeft = 0,
                alignedRight = 0,
                unexplained = 0;

            for (let y = max(1, minY - CONTEXT_Y); y <= min(h - 2, maxY + CONTEXT_Y); y++) {
                for (let x = max(1, minX - CONTEXT_X); x <= min(w - 2, maxX + CONTEXT_X); x++) {
                    const j = y * w + x,
                        at = PIXEL_BYTES * j,
                        u = at + delta;

                    const c = max(abs(a[at] - b[u]), abs(a[at + 1] - b[u + 1]), abs(a[at + 2] - b[u + 2]));

                    if (!c && originalDelta[j] >= MIN_STRONG_DELTA) {
                        aligned++;

                        if (x < minX) {
                            alignedLeft++;
                        } else if (x > maxX) {
                            alignedRight++;
                        }
                    }

                    if (c > MAX_CONTEXT_DELTA && (x < minX || x > maxX || y < minY || y > maxY)) {
                        unexplained++;
                    }
                }
            }

            // At a line boundary only one neighbor can vote. Require a fully
            // explained background and strong agreement with the rest of the line.
            const interior = aligned - alignedLeft - alignedRight;
            const lineEnd =
                unexplained === 0 &&
                max(alignedLeft, alignedRight) >= LINE_END.minSide &&
                interior >= LINE_END.minInterior &&
                strongPixels >= LINE_END.minStrong &&
                overlap >= mass * LINE_END.minOverlapFraction;

            if (
                lineEnd ||
                (aligned >= MIN_ALIGNED_PIXELS &&
                    min(alignedLeft, alignedRight) >= LINE_MIDDLE.minPerSide &&
                    unexplained <= LINE_MIDDLE.maxUnexplained &&
                    overlap > mass * LINE_MIDDLE.minOverlapFraction)
            ) {
                return true;
            }
        }
    }

    return false;
}
