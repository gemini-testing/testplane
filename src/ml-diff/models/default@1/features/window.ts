import { RGBA_CHANNELS as PIXEL_BYTES } from "../../../../constants/png";
import { margin } from "../../../tree-format";
import { channelNovelty, dominantChannel } from "./channels";
import { MIN_CHANNEL_DELTA, MISSING_SCORE, STRONG_SCORE } from "./constants";
import { updatePeak } from "./update-peak";
import { ContextFeature, measureContext, WINDOW_SIZE } from "./window-context";

import type { Forest } from "../../../tree-format";
import type { Screenshot } from "../../../types";

const { abs, min, max, sqrt } = Math;
// Window selection includes all deltas, even those below MIN_CHANNEL_DELTA.
const MIN_WINDOW_PEAK = 9;
const MIN_WINDOW_MASS = 35;

const enum WindowFeature {
    LumaMass = ContextFeature.Count,
    MediumPixels = 113,
    StrongPixels = 114,
    ExtremePixels = 115,
    EdgeMass = 116,
    Novelty = 117,
    ShiftResidual = 118,
    NeighborMismatch = 119,
    OpposingMass = 120,
    FixedWeight = 121,
    SimilarWeight = 122,
    FlatWeight = 123,
    SharedFlatWeight = 124,
    NeighborhoodError = 125,
    MeanError = 126,
    Gradient = 127,
    NeighborDelta = 128,
    SharedContrast = 129,
    DeltaVariation = 130,
    FlatMass = 131,
    SharedFlatMass = 132,
    StableMass = 133,
    RelativeError = 134,
    SharedRelativeError = 135,

    PeakNovelty = 136,
    PeakShiftResidual = 137,
    PeakFixedWeight = 138,
    PeakSimilarWeight = 139,
    PeakFlatWeight = 140,
    PeakSharedFlatWeight = 141,
    PeakFlatChange = 142,
    PeakNeighborhoodError = 143,
    PeakRelativeError = 144,
    PeakSharedRelativeError = 145,
    PeakRelativeNovelty = 146,
    PeakDeltaOverNeighbors = 147,
    PeakErrorOverNeighbors = 148,
    PeakDeltaOverGradient = 149,
    PeakDeltaOverContrast = 150,
    PeakUnopposedDelta = 151,
    PeakNeighborMismatch = 152,
    PeakRelativeShiftResidual = 153,
    PeakMassOverGradient = 154,
    PeakMassOverContrast = 155,

    ChangedPixels = 156,
    Mass = 157,
    Peak = 158,
    EnergyPerMass = 159,
    FlatCount = 160,
    DominantMass = 161,
    MinorityMass = 162,
    Bias = 163,
    BiasShare = 164,
    MassPerPixel = 165,
    RelativePeak = 166,
    Excess = 167,
    ResidualCount = 168,
    RingMass = 169,
    MassOverRing = 170,
    MassOverContext = 171,
    Normalized = 172,
}

const WINDOW_SUM_COUNT = WindowFeature.PeakNovelty - WindowFeature.LumaMass;
const WINDOW_FEATURES = WindowFeature.Normalized + WINDOW_SUM_COUNT;

// Training counts a strong change in every weaker bin as well.
const DELTA = { medium: 20, strong: 48, extreme: 128 } as const;
const MIN_LUMA_SHARE = 0.8;
const FLAT_CONTRAST = 3;
const MAX_DELTA_VARIATION = 3;
const FLAT_CHANGE = { minDelta: 18, minNeighbors: 2 } as const;

function normalized(feature: WindowFeature): number {
    return WindowFeature.Normalized + (feature - WindowFeature.LumaMass);
}

// Compare the most changed channel with the eight surrounding pixels.
function measureNeighborhood(
    a: Buffer,
    b: Buffer,
    stride: number,
    channelIndex: number,
    delta: number,
    features: Float64Array,
): void {
    const refValue = a[channelIndex];
    const actValue = b[channelIndex];
    const signedDelta = actValue - refValue;

    let refMin = 255,
        refMax = 0,
        actMin = 255,
        actMax = 0,
        stableNeighbors = 0,
        similarNeighbors = 0,
        refFlat = 0,
        actFlat = 0,
        bestSwapError = 255,
        opposite = 0,
        gradient = 0,
        bestShiftError = 255,
        neighborDelta = 0,
        signedSum = signedDelta;

    let sharedContrast = 0,
        deltaVariation = 0;

    for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
            if (!dx && !dy) {
                continue;
            }

            const offset = dy * stride + PIXEL_BYTES * dx,
                neighborIndex = channelIndex + offset,
                refNeighbor = a[neighborIndex],
                actNeighbor = b[neighborIndex],
                neighborChange = actNeighbor - refNeighbor;

            const refContrast = abs(refValue - refNeighbor),
                actContrast = abs(actValue - actNeighbor);

            if (abs(neighborChange) < MIN_CHANNEL_DELTA) {
                stableNeighbors++;
            }

            if (refContrast < FLAT_CONTRAST) {
                refFlat++;
            }

            if (actContrast < FLAT_CONTRAST) {
                actFlat++;
            }

            if (abs(neighborChange - signedDelta) <= MAX_DELTA_VARIATION) {
                similarNeighbors++;
            }

            signedSum += neighborChange;
            neighborDelta += abs(neighborChange);
            gradient += refContrast + actContrast;

            if (neighborChange * signedDelta < 0) {
                opposite += abs(neighborChange);
            }

            refMin = min(refNeighbor, refMin);
            refMax = max(refNeighbor, refMax);
            actMin = min(actNeighbor, actMin);
            actMax = max(actNeighbor, actMax);

            // A swap uses the same neighbor in both images. A shift uses opposite offsets.
            bestSwapError = min(bestSwapError, max(abs(refValue - actNeighbor), abs(actValue - refNeighbor)));
            bestShiftError = min(
                bestShiftError,
                max(abs(actValue - refNeighbor), abs(refValue - b[channelIndex - offset])),
            );

            sharedContrast += min(refContrast, actContrast);
            deltaVariation += abs(signedDelta - neighborChange);
        }
    }

    const novelty = channelNovelty(refValue, actValue, refMin, refMax, actMin, actMax),
        shiftResidual = min(delta, bestShiftError),
        neighborhoodError = abs(signedSum);

    const flatNeighbors = max(refFlat, actFlat),
        sharedFlatNeighbors = min(refFlat, actFlat);

    features[WindowFeature.Novelty] += novelty;
    features[WindowFeature.ShiftResidual] += shiftResidual;
    features[WindowFeature.NeighborMismatch] += min(bestSwapError, delta);
    features[WindowFeature.OpposingMass] += min(opposite, delta);
    features[WindowFeature.FixedWeight] += delta * stableNeighbors;
    features[WindowFeature.SimilarWeight] += delta * similarNeighbors;
    features[WindowFeature.FlatWeight] += delta * flatNeighbors;
    features[WindowFeature.SharedFlatWeight] += delta * sharedFlatNeighbors;
    features[WindowFeature.NeighborhoodError] += neighborhoodError;
    features[WindowFeature.MeanError] += min(delta, neighborhoodError / 9);
    features[WindowFeature.Gradient] += gradient;
    features[WindowFeature.NeighborDelta] += neighborDelta;
    features[WindowFeature.SharedContrast] += sharedContrast;
    features[WindowFeature.DeltaVariation] += deltaVariation;

    // Require a majority of the eight neighbors in either screenshot,
    // or at least half in both screenshots for the shared measure.
    if (flatNeighbors >= 5) {
        features[WindowFeature.FlatMass] += delta;
    }

    if (sharedFlatNeighbors >= 4) {
        features[WindowFeature.SharedFlatMass] += delta;
    }

    if (stableNeighbors >= 4) {
        features[WindowFeature.StableMass] += delta;
    }

    const relativeError = neighborhoodError / (32 + gradient),
        sharedRelativeError = neighborhoodError / (32 + sharedContrast);

    features[WindowFeature.RelativeError] += relativeError;
    features[WindowFeature.SharedRelativeError] += sharedRelativeError;

    updatePeak(features, WindowFeature.PeakNovelty, novelty);
    updatePeak(features, WindowFeature.PeakShiftResidual, shiftResidual);
    updatePeak(features, WindowFeature.PeakFixedWeight, delta * stableNeighbors);
    updatePeak(features, WindowFeature.PeakSimilarWeight, delta * similarNeighbors);
    updatePeak(features, WindowFeature.PeakFlatWeight, delta * flatNeighbors);
    updatePeak(features, WindowFeature.PeakSharedFlatWeight, delta * sharedFlatNeighbors);
    updatePeak(features, WindowFeature.PeakFlatChange, delta * abs(refFlat - actFlat));
    updatePeak(features, WindowFeature.PeakNeighborhoodError, neighborhoodError);
    updatePeak(features, WindowFeature.PeakRelativeError, relativeError);
    updatePeak(features, WindowFeature.PeakSharedRelativeError, sharedRelativeError);
    updatePeak(features, WindowFeature.PeakRelativeNovelty, novelty / (4 + min(refMax - refMin, actMax - actMin)));
    updatePeak(features, WindowFeature.PeakDeltaOverNeighbors, delta / (24 + neighborDelta));
    updatePeak(features, WindowFeature.PeakErrorOverNeighbors, neighborhoodError / (24 + neighborDelta));
    updatePeak(features, WindowFeature.PeakDeltaOverGradient, delta / (24 + gradient));
    updatePeak(features, WindowFeature.PeakDeltaOverContrast, delta / (24 + sharedContrast));
    updatePeak(features, WindowFeature.PeakUnopposedDelta, delta - min(opposite, delta));
    updatePeak(features, WindowFeature.PeakNeighborMismatch, min(delta, bestSwapError));
    updatePeak(features, WindowFeature.PeakRelativeShiftResidual, shiftResidual / (24 + gradient));
    updatePeak(features, WindowFeature.PeakMassOverGradient, (delta + neighborDelta) / (40 + gradient));
    updatePeak(features, WindowFeature.PeakMassOverContrast, (delta + neighborDelta) / (40 + sharedContrast));

    if (delta >= FLAT_CHANGE.minDelta && sharedFlatNeighbors >= FLAT_CHANGE.minNeighbors) {
        features[WindowFeature.FlatCount]++;
    }

    features[WindowFeature.Excess] += max(0, delta - gradient / 12);
    features[WindowFeature.ResidualCount] += min(1, relativeError);
}

// Use the surrounding ring to distinguish displacement, color shift and missing foreground.
export function measureWindow(
    reference: Screenshot,
    actual: Screenshot,
    x0: number,
    y0: number,
    features: Float64Array,
): void {
    const { width, height, data: a } = reference,
        b = actual.data,
        stride = width * PIXEL_BYTES;

    // All windows reuse the same buffer. Context columns precede the center window's columns.
    features.fill(0);
    measureContext(reference, actual, x0, y0, features);

    let count = 0,
        mass = 0,
        energy = 0,
        light = 0,
        dark = 0,
        peak = 0;

    const endY = min(height, y0 + WINDOW_SIZE),
        endX = min(width, x0 + WINDOW_SIZE);

    for (let y = y0; y < endY; y++) {
        for (let x = x0, i = stride * y + PIXEL_BYTES * x; x < endX; x++, i += PIXEL_BYTES) {
            const redDelta = b[i] - a[i],
                greenDelta = b[i + 1] - a[i + 1],
                blueDelta = b[i + 2] - a[i + 2],
                delta = max(abs(redDelta), abs(greenDelta), abs(blueDelta));

            if (delta < MIN_CHANNEL_DELTA) {
                continue;
            }

            const channelIndex = i + dominantChannel(redDelta, greenDelta, delta);

            const meanDelta = abs(redDelta + greenDelta + blueDelta) / 3;

            count++;
            mass += delta;
            energy += delta * delta;
            peak = max(peak, delta);

            if (b[channelIndex] > a[channelIndex]) {
                light += delta;
            } else {
                dark += delta;
            }

            if (meanDelta >= MIN_LUMA_SHARE * delta) {
                features[WindowFeature.LumaMass] += delta;
            }

            if (delta >= DELTA.medium) {
                features[WindowFeature.MediumPixels]++;
            }

            if (delta >= DELTA.strong) {
                features[WindowFeature.StrongPixels]++;
            }

            if (delta >= DELTA.extreme) {
                features[WindowFeature.ExtremePixels]++;
            }

            if (!x || !y || x + 1 >= width || y + 1 >= height) {
                features[WindowFeature.EdgeMass] += delta;
                continue;
            }

            measureNeighborhood(a, b, stride, channelIndex, delta, features);
        }
    }

    const ring = max(0, features[ContextFeature.Mass] - mass);
    const divisor = max(mass, 1);
    const bias = abs(light - dark);

    features[WindowFeature.ChangedPixels] = count;
    features[WindowFeature.Mass] = mass;
    features[WindowFeature.Peak] = peak;
    features[WindowFeature.EnergyPerMass] = energy / divisor;
    features[WindowFeature.DominantMass] = max(light, dark);
    features[WindowFeature.MinorityMass] = min(light, dark);
    features[WindowFeature.Bias] = bias;
    features[WindowFeature.BiasShare] = bias / divisor;
    features[WindowFeature.MassPerPixel] = mass / (1 + count);
    features[WindowFeature.RelativePeak] = peak / (5 + sqrt(energy));
    features[WindowFeature.RingMass] = ring;
    features[WindowFeature.MassOverRing] = mass / (60 + ring);
    features[WindowFeature.MassOverContext] = mass / (1 + features[ContextFeature.Mass]);

    for (let i = 0; i < WINDOW_SUM_COUNT; i++) {
        features[WindowFeature.Normalized + i] = features[WindowFeature.LumaMass + i] / divisor;
    }
}

export function scanWindows(
    reference: Screenshot,
    actual: Screenshot,
    emit: (x: number, y: number, peak: number, sum: number, features: Float64Array) => void,
): void {
    const { width: w, height: h, data: a } = reference,
        b = actual.data;

    const features = new Float64Array(WINDOW_FEATURES);

    for (let y0 = 0; y0 < h; y0 += WINDOW_SIZE) {
        for (let x0 = 0; x0 < w; x0 += WINDOW_SIZE) {
            let peak = 0,
                sum = 0;

            for (let y = y0; y < min(y0 + WINDOW_SIZE, h); y++) {
                for (let x = x0, i = (y * w + x) * PIXEL_BYTES; x < min(x0 + WINDOW_SIZE, w); x++, i += PIXEL_BYTES) {
                    const d = max(abs(a[i] - b[i]), abs(a[i + 1] - b[i + 1]), abs(a[i + 2] - b[i + 2]));

                    peak = max(peak, d);
                    sum += d;
                }
            }

            if (peak >= MIN_WINDOW_PEAK && sum >= MIN_WINDOW_MASS) {
                emit(x0, y0, peak, sum, features);
            }
        }
    }
}

// The pair model pools only these columns, in training order.
const SELECTED_COLUMNS = [
    ContextFeature.PeakDelta,
    ContextFeature.PeakPerpendicularError,
    ContextFeature.PeakLaplacianDelta,
    ContextFeature.PeakDeltaOverGradient,
    ContextFeature.PeakRelativeGradientDelta,
    ContextFeature.PeakAbsoluteDeltaRatio,
    ContextFeature.PeakChromaGap,
    ContextFeature.PeakInkOverChromaDelta,
    ContextFeature.MeanDelta,
    ContextFeature.BiasShare,
    ContextFeature.MaxShift,
    ContextFeature.MinShift,
    ContextFeature.Fit,
    ContextFeature.AxisFit,
    ContextFeature.UnexplainedMass,
    ContextFeature.UnexplainedPeak,
    WindowFeature.MediumPixels,
    WindowFeature.StrongPixels,
    WindowFeature.Novelty,
    WindowFeature.ShiftResidual,
    WindowFeature.FixedWeight,
    WindowFeature.FlatWeight,
    WindowFeature.NeighborDelta,
    WindowFeature.RelativeError,
    WindowFeature.SharedRelativeError,
    WindowFeature.PeakFixedWeight,
    WindowFeature.PeakSimilarWeight,
    WindowFeature.PeakFlatWeight,
    WindowFeature.PeakSharedFlatWeight,
    WindowFeature.PeakNeighborhoodError,
    WindowFeature.PeakSharedRelativeError,
    WindowFeature.PeakRelativeNovelty,
    WindowFeature.PeakUnopposedDelta,
    WindowFeature.PeakMassOverGradient,
    WindowFeature.Peak,
    WindowFeature.EnergyPerMass,
    WindowFeature.DominantMass,
    WindowFeature.MinorityMass,
    WindowFeature.BiasShare,
    WindowFeature.RelativePeak,
    WindowFeature.Excess,
    WindowFeature.ResidualCount,
    WindowFeature.MassOverRing,
    normalized(WindowFeature.EdgeMass),
    normalized(WindowFeature.ShiftResidual),
    normalized(WindowFeature.OpposingMass),
    normalized(WindowFeature.NeighborhoodError),
    normalized(WindowFeature.SharedFlatMass),
];

export const WINDOW_SCORE_OFFSET = WINDOW_FEATURES + 2 * SELECTED_COLUMNS.length;
const SUMMARY_SIZE = 21;
const MASS_SCALE = 256;
const MIN_SHIFT_PX = 0.95;

export function windowFeatures(forest: Forest, reference: Screenshot, actual: Screenshot): Float32Array {
    const output = new Float32Array(WINDOW_SCORE_OFFSET + SUMMARY_SIZE);
    const columnCount = SELECTED_COLUMNS.length;
    const means = new Float64Array(columnCount),
        peaks = new Float64Array(columnCount);

    let total = 0,
        count = 0,
        best = MISSING_SCORE,
        second = MISSING_SCORE,
        third = MISSING_SCORE,
        fourth = MISSING_SCORE,
        positive = 0,
        strong = 0,
        nearThreshold = 0,
        sum = 0,
        sumSquares = 0,
        weightedPeak = MISSING_SCORE,
        weightedMass = 0,
        shiftedMass = 0;

    scanWindows(reference, actual, (x, y, _peak, mass, features) => {
        measureWindow(reference, actual, x, y, features);

        const score = margin(forest, features);

        if (score > best) {
            fourth = third;
            third = second;
            second = best;
            best = score;
            output.set(features);
        } else if (score > second) {
            fourth = third;
            third = second;
            second = score;
        } else if (score > third) {
            fourth = third;
            third = score;
        } else if (score > fourth) {
            fourth = score;
        }

        if (score > 0) {
            positive++;
        }

        if (score > STRONG_SCORE) {
            strong++;
        }

        if (score > -STRONG_SCORE) {
            nearThreshold++;
        }

        weightedPeak = max(weightedPeak, score + Math.log1p(mass / MASS_SCALE));
        weightedMass += mass / (1 + Math.exp(-score));
        shiftedMass += mass * Number(features[ContextFeature.MaxShift] > MIN_SHIFT_PX);
        count++;
        total += mass;
        sum += score;
        sumSquares += score * score;

        for (let j = 0; j < columnCount; j++) {
            const value = features[SELECTED_COLUMNS[j]];

            peaks[j] = max(peaks[j], value);
            means[j] += value * mass;
        }
    });

    for (let i = 0; i < columnCount; i++) {
        output[WINDOW_FEATURES + i] = peaks[i];
        output[WINDOW_FEATURES + columnCount + i] = means[i] / (total || 1);
    }

    const divisor = count || 1;

    output.set(
        [
            best,
            second,
            third,
            fourth,
            best - second,
            best - sum / divisor,
            count,
            positive,
            strong,
            nearThreshold,
            positive / divisor,
            strong / divisor,
            nearThreshold / divisor,
            sum / divisor,
            sumSquares / divisor,
            weightedPeak,
            weightedMass,
            weightedMass / (1 + total),
            shiftedMass / (1 + total),
            total,
            total / divisor,
        ],
        WINDOW_SCORE_OFFSET,
    );

    return output;
}
