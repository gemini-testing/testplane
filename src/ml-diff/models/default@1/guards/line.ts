import { RGBA_CHANNELS as PIXEL_BYTES } from "../../../../constants/png";
import { distance } from "./pixels";
import type { Bounds } from "./pixels";
import type { Screenshot } from "../../../types";

const SEARCH_RADIUS = 2;
const MATCH_DELTA = 25;
const STABLE_ROW_DELTA = 28;
const MAX_LINE_COLOR_DRIFT = 4;
const MIN_EDGE_CONTRAST = 52;
const MIN_CHANGED_DELTA = 64;

// Require a strong change both at the start and on average across the run.
const MIN_LINE_DELTA = 80;

const MIN_CHANGED_FRACTION = 0.85;
const MIN_THIN_FRACTION = 0.75;
const MAX_MATCHED_FRACTION = 0.15;
const MIN_STABLE_FRACTION = 0.65;

// A one-pixel rule may have moved during rasterization. Look for its color
// above and below the original position before declaring it missing.
function hasNearbyMatch(reference: Screenshot, actual: Screenshot, i: number, y: number): boolean {
    const { width, height, data } = actual;

    for (let dy = -SEARCH_RADIUS; dy <= SEARCH_RADIUS; dy++) {
        if (
            dy &&
            y + dy >= 0 &&
            y + dy < height &&
            distance(reference.data, i, data, i + dy * width * PIXEL_BYTES) < MATCH_DELTA
        ) {
            return true;
        }
    }

    return false;
}

export function missingLine(reference: Screenshot, actual: Screenshot): Bounds | undefined {
    const { width, height, data: a } = reference;
    const b = actual.data;
    const stride = width * PIXEL_BYTES;

    // A run must beat this initial length to avoid treating short glyph strokes as rules.
    let longest = 12;
    let candidate: Bounds | undefined;

    for (let y = 1; y < height - 1; y++) {
        let start = 0,
            length = 0,
            mass = 0,
            changed = 0,
            thin = 0,
            matched = 0;

        for (let x = 0, i = y * stride; x <= width; x++, i += PIXEL_BYTES) {
            if (length && (x === width || distance(a, start, a, i) > MAX_LINE_COLOR_DRIFT)) {
                if (
                    length > longest &&
                    changed >= Math.ceil(length * MIN_CHANGED_FRACTION) &&
                    thin >= Math.ceil(length * MIN_THIN_FRACTION) &&
                    matched <= length * MAX_MATCHED_FRACTION &&
                    mass >= MIN_LINE_DELTA * length
                ) {
                    longest = length;
                    candidate = { left: x - length, right: x - 1, top: y, bottom: y };
                }

                length = 0;
            }

            if (x === width) {
                break;
            }

            const delta = distance(a, i, b, i);

            if (!length) {
                if (delta < MIN_LINE_DELTA) {
                    continue;
                }

                start = i;
                mass = changed = thin = matched = 0;
            }

            length++;
            mass += delta;
            changed += Number(delta >= MIN_CHANGED_DELTA);
            thin += Number(
                distance(a, i, a, i - stride) >= MIN_EDGE_CONTRAST &&
                    distance(a, i, a, i + stride) >= MIN_EDGE_CONTRAST,
            );
            matched += Number(delta < MATCH_DELTA || hasNearbyMatch(reference, actual, i, y));
        }
    }

    if (!candidate) {
        return;
    }

    // Only the longest run is tested. Most of it must now be flat, with
    // both neighboring rows unchanged, even if other parts of the pair moved.
    let stable = 0;
    const { left, right, top } = candidate;

    for (let x = left; x <= right; x++) {
        const i = (top * width + x) * PIXEL_BYTES;

        if (
            distance(a, i, b, i) >= MIN_CHANGED_DELTA &&
            distance(b, i, b, i - stride) < MATCH_DELTA &&
            distance(b, i, b, i + stride) < MATCH_DELTA &&
            distance(a, i - stride, b, i - stride) < STABLE_ROW_DELTA &&
            distance(a, i + stride, b, i + stride) < STABLE_ROW_DELTA &&
            !hasNearbyMatch(reference, actual, i, top)
        ) {
            stable++;
        }
    }

    return stable / longest >= MIN_STABLE_FRACTION ? candidate : undefined;
}
