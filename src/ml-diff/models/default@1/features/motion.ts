import { RGBA_CHANNELS as PIXEL_BYTES } from "../../../../constants/png";
import { updatePeak } from "./update-peak";
import type { Screenshot } from "../../../types";

// Compare registration costs in overlapping squares. Keep evidence of
// repeated rows and columns when content moves locally by a single pixel.
const { abs, min, max } = Math;
const WINDOW_SIZE = 7;
const WINDOW_STEP = 4;

// Deltas sum the absolute changes in R, G and B. Mass sums those deltas over a window.
const RUN_DELTA = 8;
const MIN_WINDOW_MASS = 240;
const MIN_WINDOW_PEAK = 48;
const ACTIVE_DELTA = 30;
const STRONG_DELTA = 90;
const MIN_MATCH_DELTA = 24;
const MIN_SHIFT_RATIO = 1.5;

// Count a brightness change only if all three channels move in the same direction.
const BRIGHTNESS_DELTA = 12;

const enum MotionFeature {
    ForwardRatio = 0,
    BidirectionalRatio = 1,
    ForwardGain = 2,
    BidirectionalGain = 3,
    Matches = 4,
    MatchedMass = 5,
    WeightedMatches = 6,
    MatchedMassPerCost = 7,
    ScaledForwardGain = 8,
    ScaledBidirectionalGain = 9,
    MatchRate = 10,
    MatchedMassShare = 11,
    WeightedMatchShare = 12,
    MatchedMassPerForwardCost = 13,
    DominantPixels = 14,
    DominantShare = 15,
    StrongPixels = 16,
    StrongShare = 17,
}

const FEATURE_COUNT = MotionFeature.StrongShare + 1;

const enum MotionSummary {
    LongestRun = 0,
    LargestRunDelta = 1,
    Best = 2,
    Second = Best + FEATURE_COUNT,
    ShiftedWindows = Second + FEATURE_COUNT,
    RatioGap,
}

export function motionFeatures(ref: Screenshot, act: Screenshot): Float32Array {
    const a = ref.data,
        b = act.data,
        { width: w, height: h } = act,
        stride = w * PIXEL_BYTES;

    const result = new Float32Array(MotionSummary.RatioGap + 1),
        row = new Int32Array(w * 2);

    let total = 0;

    for (let y = 1; y < h; y++) {
        let run = 0,
            score = 0;

        for (let x = 1, k = y * stride + PIXEL_BYTES; x < w; x++, k += PIXEL_BYTES) {
            const sameX =
                b[k] === b[k - PIXEL_BYTES] &&
                b[k + 1] === b[k - PIXEL_BYTES + 1] &&
                b[k + 2] === b[k - PIXEL_BYTES + 2];
            const sameY = b[k] === b[k - stride] && b[k + 1] === b[k - stride + 1] && b[k + 2] === b[k - stride + 2];
            // Runs of equal rows that have no matching predecessor.
            const deltaY =
                abs(a[k] - a[k - stride]) + abs(a[k + 1] - a[k - stride + 1]) + abs(a[k + 2] - a[k - stride + 2]);
            const deltaX =
                abs(a[k] - a[k - PIXEL_BYTES]) +
                abs(a[k + 1] - a[k - PIXEL_BYTES + 1]) +
                abs(a[k + 2] - a[k - PIXEL_BYTES + 2]);

            if (sameY) {
                run += Number(deltaY > RUN_DELTA);
                score += deltaY;
            } else {
                run = 0;
                score = 0;
            }

            if (sameX) {
                row[x] += Number(deltaX > RUN_DELTA);
                row[w + x] += deltaX;
            } else {
                row[x] = row[w + x] = 0;
            }

            result[MotionSummary.LongestRun] = max(result[MotionSummary.LongestRun], run, row[x]);
            result[MotionSummary.LargestRunDelta] = max(result[MotionSummary.LargestRunDelta], score, row[w + x]);
        }
    }

    // Reverse the shift when measuring the cost in the other screenshot.
    const opposite = [1, 0, 3, 2];
    const shifts = [-PIXEL_BYTES, PIXEL_BYTES, -stride, stride],
        forward = new Float64Array(shifts.length),
        backward = new Float64Array(shifts.length),
        matches = new Uint32Array(shifts.length),
        matchedMass = new Float64Array(shifts.length);

    const best = new Float64Array(FEATURE_COUNT),
        second = new Float64Array(FEATURE_COUNT),
        features = new Float64Array(FEATURE_COUNT);

    for (let y0 = 1; y0 < h - 1; y0 += WINDOW_STEP) {
        for (let x0 = 1; x0 < w - 1; x0 += WINDOW_STEP) {
            let mass = 0,
                peak = 0,
                active = 0;

            const endX = min(x0 + WINDOW_SIZE, w - 1),
                endY = min(y0 + WINDOW_SIZE, h - 1);

            for (let y = y0; y < endY; y++) {
                for (let x = x0, i = stride * y + PIXEL_BYTES * x; x < endX; x++, i += PIXEL_BYTES) {
                    const t = abs(a[i] - b[i]) + abs(a[i + 1] - b[i + 1]) + abs(a[i + 2] - b[i + 2]);

                    mass += t;
                    peak = max(peak, t);

                    if (t >= ACTIVE_DELTA) {
                        active++;
                    }
                }
            }

            if (mass < MIN_WINDOW_MASS || peak < MIN_WINDOW_PEAK) {
                continue;
            }

            forward.fill(0);
            backward.fill(0);
            matches.fill(0);
            matchedMass.fill(0);

            let darker = 0,
                lighter = 0,
                strongPixels = 0;

            for (let y = y0; y < endY; y++) {
                for (let x = x0, i = stride * y + PIXEL_BYTES * x; x < endX; x++, i += PIXEL_BYTES) {
                    const red = a[i] - b[i],
                        green = a[i + 1] - b[i + 1],
                        blue = a[i + 2] - b[i + 2],
                        delta = abs(red) + abs(green) + abs(blue);

                    if (min(red, green, blue) > BRIGHTNESS_DELTA) {
                        darker++;
                    }

                    if (max(red, green, blue) < -BRIGHTNESS_DELTA) {
                        lighter++;
                    }

                    if (delta >= STRONG_DELTA) {
                        strongPixels++;
                    }

                    for (let j = 0; j < shifts.length; j++) {
                        const k = i + shifts[j];
                        const cost = abs(b[i] - a[k]) + abs(b[i + 1] - a[k + 1]) + abs(b[i + 2] - a[k + 2]);

                        forward[j] += cost;
                        backward[j] += abs(a[i] - b[k]) + abs(a[i + 1] - b[k + 1]) + abs(a[i + 2] - b[k + 2]);

                        // Count a match only when the shift removes more than half the error.
                        if (cost < delta * 0.5 && delta >= MIN_MATCH_DELTA) {
                            matches[j]++;
                            matchedMass[j] += delta;
                        }
                    }
                }
            }

            features.fill(0);

            for (let j = 0; j < shifts.length; j++) {
                const forwardCost = forward[j],
                    backwardCost = backward[opposite[j]],
                    both = forwardCost + backwardCost;

                // Training adds a fixed cost to each denominator so that a few
                // near-perfect matches in a quiet window cannot dominate the ratios.
                updatePeak(features, MotionFeature.ForwardRatio, mass / (forwardCost + 150));
                updatePeak(features, MotionFeature.BidirectionalRatio, mass / (both + 250));
                updatePeak(features, MotionFeature.ForwardGain, mass - forwardCost);
                updatePeak(features, MotionFeature.BidirectionalGain, 2 * mass - both);
                updatePeak(features, MotionFeature.Matches, matches[j]);
                updatePeak(features, MotionFeature.MatchedMass, matchedMass[j]);
                updatePeak(features, MotionFeature.WeightedMatches, (matches[j] * mass) / (120 + forwardCost));
                updatePeak(features, MotionFeature.MatchedMassPerCost, matchedMass[j] / (150 + both));
                updatePeak(
                    features,
                    MotionFeature.ScaledForwardGain,
                    (mass - forwardCost) / Math.sqrt(100 + forwardCost),
                );
                updatePeak(features, MotionFeature.ScaledBidirectionalGain, (2 * mass - both) / Math.sqrt(200 + both));
                updatePeak(features, MotionFeature.MatchRate, matches[j] / (4 + active));
                updatePeak(features, MotionFeature.MatchedMassShare, matchedMass[j] / (50 + mass));
                updatePeak(features, MotionFeature.WeightedMatchShare, (matches[j] * matchedMass[j]) / (60 + mass));
                updatePeak(features, MotionFeature.MatchedMassPerForwardCost, matchedMass[j] / (150 + forwardCost));
            }

            features[MotionFeature.DominantPixels] = max(darker, lighter);
            features[MotionFeature.DominantShare] = max(darker, lighter) / (4 + active);
            features[MotionFeature.StrongPixels] = strongPixels;
            features[MotionFeature.StrongShare] = strongPixels / (2 + active);

            for (let j = 0; j < features.length; j++) {
                if (features[j] > best[j]) {
                    second[j] = best[j];
                    best[j] = features[j];
                } else if (features[j] > second[j]) {
                    second[j] = features[j];
                }
            }

            if (features[MotionFeature.ForwardRatio] > MIN_SHIFT_RATIO) {
                total++;
            }
        }
    }

    result.set(best, MotionSummary.Best);
    result.set(second, MotionSummary.Second);
    result[MotionSummary.ShiftedWindows] = total;
    result[MotionSummary.RatioGap] = best[MotionFeature.ForwardRatio] - second[MotionFeature.ForwardRatio];

    return result;
}
