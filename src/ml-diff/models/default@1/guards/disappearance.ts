import { RGBA_CHANNELS as PIXEL_BYTES } from "../../../../constants/png";
import { distance, MIN_CHANGE_DELTA } from "./pixels";
import type { Bounds } from "./pixels";
import type { Screenshot } from "../../../types";

const { abs, max, min } = Math;

// Mass sums the channel deltas across a connected component. Require a clear
// peak and several strong pixels so a wide area of weak noise cannot qualify.
const MIN_MASS = 120;
const MIN_PEAK_DELTA = 40;
const MIN_STRONG_DELTA = 24;
const MIN_CANDIDATE_STRONG_PIXELS = 3;
const MAX_SHAPE_WIDTH = 320;
const MAX_SHAPE_HEIGHT = 150;

const MAX_FILL_DELTA = 5;
const MAX_RING_DELTA = 12;
const MAX_CENTER_SHIFT = 16;
const MIN_ISOLATED_STRONG_PIXELS = 5;

interface Component extends Bounds {
    size: number;
    strong: number;
    origin: number;
}

// Compare each connected change with a flat background in both directions.
// A nearby addition could account for a missing shape (e.g. a shifted glyph).
function candidates(reference: Screenshot, actual: Screenshot): Component[] {
    const { width, height, data: a } = reference;
    const b = actual.data;
    const mask = new Uint8Array(width * height);
    const queue = new Int32Array(mask.length);
    const result: Component[] = [];

    for (let i = 0, offset = 0; i < mask.length; i++, offset += PIXEL_BYTES) {
        const delta = distance(a, offset, b, offset);

        if (delta >= MIN_CHANGE_DELTA) {
            mask[i] = delta;
        }
    }

    for (let start = 0; start < mask.length; start++) {
        if (!mask[start]) {
            continue;
        }

        let size = 1,
            mass = mask[start],
            peak = mass,
            strong = Number(mass >= MIN_STRONG_DELTA);
        let left = width,
            right = 0,
            top = height,
            bottom = 0;

        queue[0] = start;
        mask[start] = 0;

        for (let next = 0; next < size; next++) {
            const index = queue[next],
                x = index % width,
                y = Math.floor(index / width);

            left = min(left, x);
            right = max(right, x);
            top = min(top, y);
            bottom = max(bottom, y);

            for (let row = max(0, y - 1); row <= min(height - 1, y + 1); row++) {
                const end = row * width + min(width - 1, x + 1);

                for (let i = row * width + max(0, x - 1); i <= end; i++) {
                    if (!mask[i]) {
                        continue;
                    }

                    mass += mask[i];
                    peak = max(peak, mask[i]);
                    strong += Number(mask[i] >= MIN_STRONG_DELTA);
                    queue[size++] = i;
                    mask[i] = 0;
                }
            }
        }

        if (
            mass >= MIN_MASS &&
            peak >= MIN_PEAK_DELTA &&
            strong >= MIN_CANDIDATE_STRONG_PIXELS &&
            right - left < MAX_SHAPE_WIDTH &&
            bottom - top < MAX_SHAPE_HEIGHT &&
            left > 0 &&
            top > 0 &&
            right < width - 1 &&
            bottom < height - 1
        ) {
            result.push({ left, right, top, bottom, size, strong, origin: start * PIXEL_BYTES });
        }
    }

    return result;
}

// The destination must be uniform inside the box. Its surrounding ring must
// have the same background in both screenshots.
function isFlat(box: Component, source: Screenshot, destination: Screenshot, radius: number): boolean {
    const { width, height, data } = destination;
    const { left, right, top, bottom, origin } = box;

    for (let y = max(0, top - radius); y <= min(height - 1, bottom + radius); y++) {
        for (let x = max(0, left - radius); x <= min(width - 1, right + radius); x++) {
            const i = (y * width + x) * PIXEL_BYTES;

            if (x >= left && x <= right && y >= top && y <= bottom) {
                if (distance(data, i, data, origin) > MAX_FILL_DELTA) {
                    return false;
                }
            } else if (
                distance(data, i, data, origin) > MAX_RING_DELTA ||
                distance(source.data, i, data, origin) > MAX_RING_DELTA
            ) {
                return false;
            }
        }
    }

    return true;
}

const MINUS = { minWidth: 4, minAspectRatio: 2.5 } as const;
const DECIMAL = { minSide: 2, maxSide: 5, minFill: 0.6 } as const;
const INK_RADIUS_X = 11;
const INK_RADIUS_Y = 5;
const MIN_INK_PIXELS = 4;
const INK_CONTRAST = 22;

function isPunctuation(box: Component, reference: Screenshot, actual: Screenshot): boolean {
    const { left, right, top, bottom, origin } = box;
    const w = right - left + 1,
        h = bottom - top + 1;

    const minus = w >= MINUS.minWidth && w >= MINUS.minAspectRatio * h;
    const decimal =
        w >= DECIMAL.minSide &&
        h >= DECIMAL.minSide &&
        w <= DECIMAL.maxSide &&
        h <= DECIMAL.maxSide &&
        box.size >= w * h * DECIMAL.minFill;

    if (!minus && !decimal) {
        return false;
    }

    const { width, height, data } = actual;
    let before = 0,
        after = 0;

    // Look for ink in both screenshots to the right of a minus or on both sides of a decimal point.
    for (let y = max(0, top - INK_RADIUS_Y); y <= min(height - 1, bottom + INK_RADIUS_Y); y++) {
        for (let x = max(0, left - INK_RADIUS_X); x <= min(width - 1, right + INK_RADIUS_X); x++) {
            if (x >= left - 1 && x <= right + 1) {
                continue;
            }

            const i = (y * width + x) * PIXEL_BYTES;

            if (min(distance(data, i, data, origin), distance(reference.data, i, data, origin)) > INK_CONTRAST) {
                if (x > right) {
                    after++;
                } else {
                    before++;
                }
            }
        }
    }

    return after >= MIN_INK_PIXELS && (minus || before >= MIN_INK_PIXELS);
}

export function missingShapes(reference: Screenshot, actual: Screenshot): Bounds[] {
    const components = candidates(reference, actual);
    const removed = components.filter(box => isFlat(box, reference, actual, 1));
    const added = components.filter(box => isFlat(box, actual, reference, 1));

    return removed.filter(box => {
        // The sums of opposite bounds are twice the center coordinates.
        const nearby = added.some(
            other =>
                abs(other.left + other.right - (box.left + box.right)) <= 2 * MAX_CENTER_SHIFT &&
                abs(other.top + other.bottom - (box.top + box.bottom)) <= 2 * MAX_CENTER_SHIFT,
        );

        if (nearby) {
            return false;
        }

        // A single punctuation mark can be smaller and closer to text than an isolated shape.
        return (
            (box.strong >= MIN_ISOLATED_STRONG_PIXELS && isFlat(box, reference, actual, 2)) ||
            (removed.length === 1 && isPunctuation(box, reference, actual))
        );
    });
}
