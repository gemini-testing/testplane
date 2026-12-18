import { RGBA_CHANNELS as PIXEL_BYTES } from "../../../../constants/png";
import type { Screenshot } from "../../../types";

const MIN_BOUNDS_DELTA = 3;
const MIN_ARC_DELTA = 8;
const MIN_PEAK_DELTA = 20;
const MIN_ARC_PIXELS = 3;
const MIN_CORNER_SIZE = 3;
const MAX_CORNER_SIZE = 16;

// Look for a moving mask at mirrored corners of the changed rectangle.
// Use only the outside boundary, so resampling inside the picture is immaterial.
function arc(a: Buffer, b: Buffer, origin: number, dx: number, dy: number, limit: number): number {
    const r = a[origin],
        g = a[origin + 1],
        blue = a[origin + 2];
    const distance = (d: Buffer, i: number): number =>
        Math.max(Math.abs(d[i] - r), Math.abs(d[i + 1] - g), Math.abs(d[i + 2] - blue));

    function inset(d: Buffer, step: number): number {
        let n = 0;

        while (n < limit && !distance(d, origin + step * n)) {
            n++;
        }

        return n;
    }

    // A circular corner has equal horizontal and vertical insets.
    const u = inset(a, dx),
        v = inset(b, dx);

    if (!u || !v || u === limit || v === limit || inset(a, dy) !== u || inset(b, dy) !== v) {
        return 0;
    }

    // Follow the flat background through each scanline, up to and including
    // the first shared foreground pixel. The boundary must move consistently.
    let moved = false,
        count = 0,
        peak = 0;

    for (let y = 0; y < Math.max(u, v); y++) {
        for (let x = 0; x <= Math.max(u, v); x++) {
            const i = origin + y * dy + x * dx;
            const before = distance(a, i),
                after = distance(b, i);
            const delta = after - before;

            if (Math.abs(delta) >= MIN_ARC_DELTA) {
                if (delta * peak < 0 || delta * (u - v) < 0) {
                    return 0;
                }

                count++;
                if (Math.abs(delta) > Math.abs(peak)) {
                    peak = delta;
                }
            }

            if (before && after) {
                break;
            }

            if (before || after) {
                moved = true;
            }
        }
    }

    // When the intercepts coincide require a sustained change along the arc.
    return moved && count >= MIN_ARC_PIXELS && (u !== v || count > u) ? peak : 0;
}

export function hasCornerChange(
    { width, height, data: a }: Screenshot,
    { width: w, height: h, data: b }: Screenshot,
): boolean {
    if (w !== width || h !== height) {
        return false;
    }

    let left = w,
        top = h,
        right = -1,
        bottom = -1;
    const stride = PIXEL_BYTES * w;
    const same = (i: number): boolean =>
        Math.abs(a[i] - b[i]) < MIN_BOUNDS_DELTA &&
        Math.abs(a[i + 1] - b[i + 1]) < MIN_BOUNDS_DELTA &&
        Math.abs(a[i + 2] - b[i + 2]) < MIN_BOUNDS_DELTA;

    for (let y = 0; y < h; y++) {
        const row = y * stride;
        let x = 0;

        while (x < w && same(row + x * PIXEL_BYTES)) {
            x++;
        }

        if (x === w) {
            continue;
        }

        left = Math.min(left, x);
        top = Math.min(top, y);
        bottom = y;
        x = w - 1;

        while (x > right && same(row + x * PIXEL_BYTES)) {
            x--;
        }

        right = x;
    }

    // Keep opposite corner searches disjoint, even on small icons.
    const limit = Math.min(MAX_CORNER_SIZE, Math.floor((right - left + 1) / 2), Math.floor((bottom - top + 1) / 2));

    if (limit < MIN_CORNER_SIZE) {
        return false;
    }

    const peaks = [
        arc(a, b, top * stride + left * PIXEL_BYTES, PIXEL_BYTES, stride, limit),
        arc(a, b, top * stride + right * PIXEL_BYTES, -PIXEL_BYTES, stride, limit),
        arc(a, b, bottom * stride + left * PIXEL_BYTES, PIXEL_BYTES, -stride, limit),
        arc(a, b, bottom * stride + right * PIXEL_BYTES, -PIXEL_BYTES, -stride, limit),
    ];

    // Require two corners moving in the same direction and at least one clear change.
    return peaks.some(p => Math.abs(p) >= MIN_PEAK_DELTA && peaks.filter(q => p * q > 0).length >= 2);
}
