import { RGBA_CHANNELS as PIXEL_BYTES } from "../../../../constants/png";
import { channelNovelty, dominantChannel } from "./channels";
import type { Screenshot } from "../../../types";

const { abs, min, max } = Math;
const CONTEXT_RADIUS = 4;
const MIN_INK_RGB_SUM_DELTA = 72; // An average change of 24 levels across the three channels.

// Skip specks and page-wide changes to focus on glyphs and small icons.
const MIN_PEAK_DELTA = 12;
const MIN_DELTA_SUM = 50;
const MIN_PIXELS = 3;
const MAX_PIXELS = 1200;
const MAX_SPAN = 92; // A coordinate span of 92 covers 93 pixels.
const STRONG_DELTA = 64;
const MIN_SAME_SIGN_NEIGHBORS = 4;
const MIN_FIXED_NEIGHBORS = 3;

// Columns reused by the pair classifier for the highest-scoring component.
export const enum ComponentFeature {
    Peak = 0,
    Size = 1,
    ShortSide = 2,
    LongSide = 3,
    Density = 5,
    MeanDelta = 7,
    EnergyShare = 10,
    InkShare = 12,
    BiasShare = 16,
    SurroundingCount = 19,
    SurroundingPeak = 21,
    RelativeSurroundingMass = 22,
    FlatShare = 32,
    MeanFixedNeighbors = 34,
    Novelty = 38,
    DeltaOverHighContrast = 43,
}

// Flood-fill eight-connected pixels and measure each group against its surroundings.
export function scanComponents(
    ref: Screenshot,
    act: Screenshot,
    emit: (features: Float32Array, pixels: Int32Array, size: number) => boolean,
): void {
    const a = ref.data,
        b = act.data,
        { width: w, height: h } = act;

    const delta = new Uint8Array(w * h),
        queue = new Int32Array(w * h);

    for (let i = 0, k = 0; i < delta.length; i++, k += PIXEL_BYTES) {
        delta[i] = max(abs(a[k] - b[k]), abs(a[k + 1] - b[k + 1]), abs(a[k + 2] - b[k + 2]));
    }

    for (let i = 0; i < delta.length; i++) {
        if (!delta[i]) {
            continue;
        }

        let left = w,
            right = 0,
            top = h,
            bottom = 0,
            peak = delta[i],
            sum = peak,
            ink = 0,
            size = 1;

        queue[0] = i;
        delta[i] = 0;

        let darker = 0,
            lighter = 0;

        for (let next = 0; next < size; next++) {
            const j = queue[next],
                x = j % w,
                y = Math.floor(j / w),
                k = PIXEL_BYTES * j;

            left = min(x, left);
            right = max(x, right);
            top = min(y, top);
            bottom = max(y, bottom);

            const v = a[k] + a[k + 1] + a[k + 2] - b[k] - b[k + 1] - b[k + 2];

            if (v > 0) {
                darker += v;
            } else {
                lighter -= v;
            }

            if (abs(v) >= MIN_INK_RGB_SUM_DELTA) {
                ink++;
            }

            for (let b0 = max(0, y - 1); b0 <= min(h - 1, y + 1); b0++) {
                for (let u = b0 * w + max(0, x - 1), end = b0 * w + min(w - 1, x + 1); u <= end; u++) {
                    if (!delta[u]) {
                        continue;
                    }

                    sum += delta[u];
                    peak = max(peak, delta[u]);
                    queue[size++] = u;
                    delta[u] = 0;
                }
            }
        }

        if (
            peak < MIN_PEAK_DELTA ||
            size < MIN_PIXELS ||
            size > MAX_PIXELS ||
            max(right - left, bottom - top) > MAX_SPAN ||
            sum < MIN_DELTA_SUM
        ) {
            continue;
        }

        let surroundingMass = 0,
            surroundingCount = 0,
            surroundingPeak = 0;

        for (let y = max(0, top - CONTEXT_RADIUS); y <= min(h - 1, bottom + CONTEXT_RADIUS); y++) {
            for (let x = max(0, left - CONTEXT_RADIUS); x <= min(w - 1, right + CONTEXT_RADIUS); x++) {
                if (x >= left && x <= right && y >= top && y <= bottom) {
                    continue;
                }

                const k = PIXEL_BYTES * (y * w + x);
                const d = max(abs(a[k] - b[k]), abs(a[k + 1] - b[k + 1]), abs(a[k + 2] - b[k + 2]));

                if (d) {
                    surroundingCount++;
                }

                surroundingMass += d;
                surroundingPeak = max(d, surroundingPeak);
            }
        }

        let step = 0,
            dr = 0,
            dg = 0,
            db = 0,
            flat = 0,
            hue = 0,
            span = 0,
            dist = 0,
            loss = 0,
            gain = 0,
            refContrastSum = 0,
            actContrastSum = 0,
            sharp = 0,
            elastic = 0,
            other = 0,
            similarCount = 0,
            transfer = 0;

        let maxSolid = 0,
            same = 0,
            novel = 0,
            maximum = 0,
            strict = 0,
            level = 0,
            near = 0,
            perimeter = 0,
            wide = 0;

        for (let z = 0; z < size; z++) {
            const j = queue[z],
                k = PIXEL_BYTES * j,
                red = b[k] - a[k],
                green = b[k + 1] - a[k + 1],
                blue = b[k + 2] - a[k + 2];

            dr += red;
            dg += green;
            db += blue;
            hue += max(red, green, blue) - min(red, green, blue);

            const v = max(abs(red), abs(green), abs(blue)),
                channel = k + dominantChannel(red, green, v),
                c = a[channel],
                u = b[channel];

            step += v * v;
            span += max(a[k], a[k + 1], a[k + 2]) - min(a[k], a[k + 1], a[k + 2]);

            if (v > STRONG_DELTA) {
                wide++;
            }

            if (j < w || j >= w * (h - 1) || !((j + 1) % w) || j % w === 0) {
                continue;
            }

            let refContrast = 0,
                actContrast = 0,
                similar = 0,
                match = 0,
                lowerA = 255,
                upperA = 0,
                lowerB = 255,
                upperB = 0,
                nearestRef = 255,
                nearestAct = 255,
                neighborDelta = 0;

            for (let y = channel - w * PIXEL_BYTES; y <= channel + w * PIXEL_BYTES; y += w * PIXEL_BYTES) {
                for (let t = y - PIXEL_BYTES; t <= y + PIXEL_BYTES; t += PIXEL_BYTES) {
                    if (t === channel) {
                        continue;
                    }

                    const r = a[t],
                        s = b[t];

                    refContrast += abs(c - r);
                    actContrast += abs(u - s);
                    lowerA = min(lowerA, r);
                    upperA = max(upperA, r);
                    lowerB = min(lowerB, s);
                    upperB = max(upperB, s);
                    nearestRef = min(nearestRef, abs(r - u));
                    nearestAct = min(nearestAct, abs(s - c));
                    neighborDelta += s - r;

                    if (r === s) {
                        match++;
                    }

                    if ((u - c) * (s - r) > 0) {
                        similar++;
                    }
                }
            }

            const extra = channelNovelty(c, u, lowerA, upperA, lowerB, upperB);

            refContrastSum += refContrast;
            actContrastSum += actContrast;
            loss += max(0, refContrast - actContrast);
            gain += max(0, actContrast - refContrast);
            flat += min(refContrast, actContrast) < 4 ? v : 0;
            maxSolid = max(maxSolid, v * match);
            same += v * match;
            strict += match;
            dist += abs(u - c + neighborDelta);
            level += abs(u - c + neighborDelta) / (40 + min(refContrast, actContrast));
            novel += extra;
            maximum = max(maximum, extra);
            transfer += min(v, nearestRef + nearestAct);
            sharp += v / (24 + min(refContrast, actContrast));
            elastic += v / (24 + max(refContrast, actContrast));
            near += v * similar;

            if (similar >= MIN_SAME_SIGN_NEIGHBORS) {
                other += v;
            }

            if (match >= MIN_FIXED_NEIGHBORS) {
                perimeter += v;
            }

            similarCount += similar;
        }

        const short = min(right - left + 1, bottom - top + 1),
            long = max(right - left + 1, bottom - top + 1),
            bias = max(abs(dr), abs(dg), abs(db));

        const features = Float32Array.of(
            peak,
            size,
            short,
            long,
            short / long,
            size / (short * long),
            sum,
            sum / size,
            sum / peak,
            step / sum,
            step / (sum * sum),
            ink,
            ink / size,
            wide,
            wide / size,
            bias,
            bias / sum,
            hue / sum,
            span / size,
            surroundingCount,
            surroundingMass,
            surroundingPeak,
            surroundingMass / (1 + sum),
            peak / (2 + surroundingPeak),
            min(darker, lighter) / sum,
            max(darker, lighter) / sum,
            refContrastSum,
            actContrastSum,
            abs(refContrastSum - actContrastSum) / (64 + min(refContrastSum, actContrastSum)),
            loss,
            gain,
            min(loss, gain) / (12 + max(loss, gain)),
            flat / sum,
            maxSolid,
            same / sum,
            strict / size,
            dist / sum,
            level,
            novel,
            novel / sum,
            maximum,
            transfer / sum,
            sharp,
            elastic,
            sharp / size,
            elastic / size,
            near / sum,
            other / sum,
            perimeter / sum,
            similarCount / size,
            sum / (20 + min(refContrastSum, actContrastSum)),
            sum / (20 + max(refContrastSum, actContrastSum)),
            peak / (sum / size),
            max(abs(dr - dg), abs(dg - db), abs(dr - db)) / sum,
        );

        if (emit(features, queue, size)) {
            return;
        }
    }
}
