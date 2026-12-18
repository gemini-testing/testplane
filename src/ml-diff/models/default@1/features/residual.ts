import { RGBA_CHANNELS as PIXEL_BYTES } from "../../../../constants/png";
import { channelNovelty, dominantChannel } from "./channels";
import { MIN_CHANNEL_DELTA } from "./constants";
import { updatePeak } from "./update-peak";
import type { Screenshot } from "../../../types";

// Look for small changes that survive smoothing. A resampling difference typically
// cancels locally, with residual energy proportional to the surrounding texture.
// Test the actual RGB channels in both directions, including at thin glyph edges.
const { abs, min, max } = Math;
const TILE_SIZE = 6;
const STRONG_DELTA = 32;
const FLAT_DELTA = 2;
const NEIGHBORS = 8; // The surrounding pixels of a 3×3 neighborhood.
const MIN_COHERENT_NEIGHBORS = 6;
const CONTRAST_ALLOWANCE = 0.25;

// Training normalizes the center pixel and the whole neighborhood separately.
const PIXEL_CONTRAST_OFFSET = 12;
const RESIDUAL_CONTRAST_OFFSET = 24;

const enum ResidualFeature {
    EdgeMass = 0,
    PeakResidual = 1,
    PeakResidualOverLowContrast = 2,
    PeakResidualOverHighContrast = 3,
    PeakDeltaOverLowContrast = 4,
    PeakDeltaOverHighContrast = 5,
    PeakNovelty = 6,
    Novelty = 7,
    ExcessMass = 8,
    PeakFixedWeight = 9,
    PeakQuietMismatch = 10,
    PeakFlatWeight = 11,
    PeakSameSignWeight = 12,
    QuietWeight = 13,
    FlatWeight = 14,
    SameSignWeight = 15,
    Mismatch = 16,
    DeltaOverLowContrast = 17,
    ResidualOverHighContrast = 18,
    PeakContrastChange = 19,
    PeakRelativeContrastChange = 20,
    ContrastChange = 21,
    PeakChroma = 22,
    Chroma = 23,
    ExcessChroma = 24,
    LowContrastMass = 25,
    StableNeighborWeight = 26,
    QuietExcess = 27,
    LargeDeltaMass = 28,
    PeakMismatch = 29,
    Residual = 30,
    Energy = 31,
    GrayMass = 32,
    QuietNovelty = 33,
    FlatNovelty = 34,
    SameSignExcess = 35,

    Mass = 36,
    Peak = 37,
    Bias = 38,
    StrongPixels = 39,
    ActivePixels = 40,
    ShiftRatio = 41,
    ShiftGain = 42,
    RelativeContrastChange = 43,
    MassOverLowContrast = 44,
    MassOverHighContrast = 45,
    ResidualPerCost = 46,
    BiasPerCost = 47,
    CoherentMass = 48,
    BrightnessImbalance = 49,
    PeakPerPixel = 50,
    WeightedBias = 51,
    PeakEnergyShare = 52,
    EnergyOverContrast = 53,
    ChromaBias = 54,
    RelativeImbalance = 55,
}

const FEATURE_COUNT = ResidualFeature.RelativeImbalance + 1;
const SUMMARY_SIZE = 16;

const enum Pool {
    Peak = 0,
    Second = FEATURE_COUNT,
    RelativeGap = 2 * FEATURE_COUNT,
    Mean = 3 * FEATURE_COUNT,
    PeakShare = 4 * FEATURE_COUNT,
    Summary = 5 * FEATURE_COUNT,
}

export function residualFeatures(reference: Screenshot, actual: Screenshot): Float32Array {
    const { data: ref, width, height } = reference;
    const act = actual.data;
    const stride = PIXEL_BYTES * width;

    const top = new Float64Array(FEATURE_COUNT),
        second = new Float64Array(FEATURE_COUNT),
        sum = new Float64Array(FEATURE_COUNT),
        features = new Float64Array(FEATURE_COUNT);

    let tileCount = 0,
        total = 0,
        sumSquares = 0,
        changedPixels = 0,
        strongPixels = 0,
        activePixels = 0,
        red = 0,
        green = 0,
        blue = 0,
        peak = 0,
        chroma = 0,
        flatPixels = 0,
        grayPixels = 0,
        edgeMass = 0;

    for (let y0 = 0; y0 < height; y0 += TILE_SIZE) {
        for (let x0 = 0; x0 < width; x0 += TILE_SIZE) {
            let mass = 0,
                active = 0,
                tileRed = 0,
                tileGreen = 0,
                tileBlue = 0,
                strong = 0,
                tilePeak = 0;
            let tileRefContrast = 0,
                tileActContrast = 0,
                interiorMass = 0,
                leftCost = 0,
                rightCost = 0,
                upCost = 0,
                downCost = 0,
                coherentMass = 0;

            let residual = 0,
                contrastCost = 0,
                lightMass = 0,
                darkMass = 0;

            features.fill(0);

            const endX = min(x0 + TILE_SIZE, width),
                endY = min(y0 + TILE_SIZE, height);

            for (let y = y0; y < endY; y++) {
                for (let x = x0, i = y * stride + x0 * PIXEL_BYTES; x < endX; x++, i += PIXEL_BYTES) {
                    const redDelta = act[i] - ref[i],
                        greenDelta = act[i + 1] - ref[i + 1],
                        blueDelta = act[i + 2] - ref[i + 2];

                    if (redDelta === 0 && greenDelta === 0 && blueDelta === 0) {
                        continue;
                    }

                    const delta = max(abs(redDelta), abs(greenDelta), abs(blueDelta)),
                        chromaDelta = max(redDelta, greenDelta, blueDelta) - min(redDelta, greenDelta, blueDelta);

                    // The image summary includes even the faint changes skipped by the tile scan.
                    changedPixels++;

                    if (!chromaDelta) {
                        grayPixels++;
                    }

                    chroma += chromaDelta;
                    total += delta;
                    sumSquares += delta * delta;
                    peak = max(peak, delta);
                    red += redDelta;
                    green += greenDelta;
                    blue += blueDelta;

                    if (delta < MIN_CHANNEL_DELTA) {
                        continue;
                    }

                    activePixels++;
                    mass += delta;
                    active++;

                    if (delta >= STRONG_DELTA) {
                        strongPixels++;
                        strong++;
                    }

                    tileRed += redDelta;
                    tileGreen += greenDelta;
                    tileBlue += blueDelta;
                    tilePeak = max(tilePeak, delta);

                    if (!x || !y || x + 1 === width || y + 1 === height) {
                        edgeMass += delta;
                        features[ResidualFeature.EdgeMass] += delta;
                        continue;
                    }

                    const center = i + dominantChannel(redDelta, greenDelta, delta),
                        refValue = ref[center],
                        actValue = act[center],
                        signedDelta = actValue - refValue;

                    let refMin = 255,
                        refMax = 0,
                        actMin = 255,
                        actMax = 0;
                    let refNeighborSum = 0,
                        actNeighborSum = 0,
                        refContrast = 0,
                        actContrast = 0;
                    let unchanged = 0,
                        sameSign = 0,
                        quiet = 0,
                        refFlat = 0,
                        actFlat = 0;
                    let refToAct = 255,
                        actToRef = 255;

                    for (let row = center - stride; row <= center + stride; row += stride) {
                        for (let neighbor = row - PIXEL_BYTES; neighbor <= row + PIXEL_BYTES; neighbor += PIXEL_BYTES) {
                            if (neighbor === center) {
                                continue;
                            }

                            const refNeighbor = ref[neighbor],
                                actNeighbor = act[neighbor],
                                refDistance = abs(refValue - refNeighbor),
                                actDistance = abs(actValue - actNeighbor);

                            refNeighborSum += refNeighbor;
                            actNeighborSum += actNeighbor;
                            refContrast += refDistance;
                            actContrast += actDistance;
                            refMin = min(refMin, refNeighbor);
                            refMax = max(refMax, refNeighbor);
                            actMin = min(actMin, actNeighbor);
                            actMax = max(actMax, actNeighbor);

                            // Match each center to its closest neighbor in the other image.
                            refToAct = min(refToAct, abs(refValue - actNeighbor));
                            actToRef = min(actToRef, abs(actValue - refNeighbor));

                            if (refNeighbor === actNeighbor) {
                                unchanged++;
                            }

                            if (abs(refNeighbor - actNeighbor) < MIN_CHANNEL_DELTA) {
                                quiet++;
                            }

                            if ((actNeighbor - refNeighbor) * signedDelta > 0) {
                                sameSign++;
                            }

                            if (refDistance < FLAT_DELTA) {
                                refFlat++;
                            }

                            if (actDistance < FLAT_DELTA) {
                                actFlat++;
                            }
                        }
                    }

                    // Opposite errors cancel when summing the center and its eight neighbors.
                    const localResidual = abs(signedDelta + actNeighborSum - refNeighborSum),
                        lowContrast = min(refContrast, actContrast),
                        highContrast = max(refContrast, actContrast),
                        novelty = channelNovelty(refValue, actValue, refMin, refMax, actMin, actMax),
                        neighborhoodRange = max(refMax - refMin, actMax - actMin),
                        contrastChange = abs(refContrast - actContrast),
                        flatNeighbors = max(refFlat, actFlat),
                        mismatch = min(delta, refToAct + actToRef);

                    // Evaluate one common shift for the whole tile in each direction.
                    leftCost += abs(actValue - ref[center - PIXEL_BYTES]);
                    rightCost += abs(actValue - ref[center + PIXEL_BYTES]);
                    upCost += abs(actValue - ref[center - stride]);
                    downCost += abs(actValue - ref[center + stride]);
                    interiorMass += delta;
                    tileRefContrast += refContrast;
                    tileActContrast += actContrast;
                    residual += localResidual;
                    contrastCost += lowContrast;

                    if (!lowContrast) {
                        flatPixels++;
                    }

                    if (sameSign >= MIN_COHERENT_NEIGHBORS) {
                        coherentMass += delta;
                    }

                    if (redDelta + greenDelta + blueDelta > 0) {
                        lightMass += delta;
                    } else {
                        darkMass += delta;
                    }

                    // Offsets in the denominators limit the effect of tiny changes on flat backgrounds.
                    const relativeResidual = localResidual / (RESIDUAL_CONTRAST_OFFSET + highContrast);
                    const relativeDelta = delta / (PIXEL_CONTRAST_OFFSET + lowContrast);

                    updatePeak(features, ResidualFeature.PeakResidual, localResidual);
                    updatePeak(
                        features,
                        ResidualFeature.PeakResidualOverLowContrast,
                        localResidual / (RESIDUAL_CONTRAST_OFFSET + lowContrast),
                    );
                    updatePeak(features, ResidualFeature.PeakResidualOverHighContrast, relativeResidual);
                    updatePeak(features, ResidualFeature.PeakDeltaOverLowContrast, relativeDelta);
                    updatePeak(
                        features,
                        ResidualFeature.PeakDeltaOverHighContrast,
                        delta / (PIXEL_CONTRAST_OFFSET + highContrast),
                    );

                    updatePeak(features, ResidualFeature.PeakNovelty, novelty);
                    features[ResidualFeature.Novelty] += novelty;
                    features[ResidualFeature.ExcessMass] += max(0, delta - CONTRAST_ALLOWANCE * neighborhoodRange);
                    updatePeak(features, ResidualFeature.PeakFixedWeight, delta * unchanged);
                    updatePeak(features, ResidualFeature.PeakQuietMismatch, mismatch * quiet);
                    updatePeak(features, ResidualFeature.PeakFlatWeight, delta * flatNeighbors);
                    updatePeak(features, ResidualFeature.PeakSameSignWeight, delta * sameSign);
                    features[ResidualFeature.QuietWeight] += delta * quiet;
                    features[ResidualFeature.FlatWeight] += delta * flatNeighbors;
                    features[ResidualFeature.SameSignWeight] += delta * sameSign;
                    features[ResidualFeature.Mismatch] += mismatch;
                    features[ResidualFeature.DeltaOverLowContrast] += relativeDelta;
                    features[ResidualFeature.ResidualOverHighContrast] += relativeResidual;

                    updatePeak(features, ResidualFeature.PeakContrastChange, contrastChange);
                    updatePeak(
                        features,
                        ResidualFeature.PeakRelativeContrastChange,
                        contrastChange / (32 + lowContrast),
                    );
                    features[ResidualFeature.ContrastChange] += contrastChange;
                    updatePeak(features, ResidualFeature.PeakChroma, chromaDelta);
                    features[ResidualFeature.Chroma] += chromaDelta;
                    features[ResidualFeature.ExcessChroma] += max(0, chromaDelta - delta * 0.5);
                    features[ResidualFeature.LowContrastMass] += lowContrast < 32 ? delta : 0;

                    features[ResidualFeature.QuietExcess] +=
                        min(delta, max(0, delta - CONTRAST_ALLOWANCE * (highContrast / NEIGHBORS))) * quiet;
                    features[ResidualFeature.LargeDeltaMass] += delta * Number(delta > 16);
                    updatePeak(features, ResidualFeature.PeakMismatch, mismatch);
                    features[ResidualFeature.Residual] += localResidual;
                    features[ResidualFeature.Energy] += delta * delta;
                    features[ResidualFeature.GrayMass] += delta * Number(delta >= 4 && chromaDelta === 0);
                    features[ResidualFeature.QuietNovelty] += novelty * (quiet + 1);
                    features[ResidualFeature.FlatNovelty] += novelty * flatNeighbors;
                    features[ResidualFeature.SameSignExcess] += delta * max(0, sameSign - NEIGHBORS / 2);
                }
            }

            if (!active) {
                continue;
            }

            const bias = max(abs(tileRed), abs(tileGreen), abs(tileBlue));
            const bestShiftCost = min(leftCost, rightCost, upCost, downCost);
            const minContrast = min(tileRefContrast, tileActContrast);
            const maxContrast = max(tileRefContrast, tileActContrast);
            const imbalance = abs(lightMass - darkMass);

            // Both columns count the same neighbors in the original training matrix.
            features[ResidualFeature.StableNeighborWeight] = features[ResidualFeature.QuietWeight];
            features[ResidualFeature.Mass] = mass;
            features[ResidualFeature.Peak] = tilePeak;
            features[ResidualFeature.Bias] = bias;
            features[ResidualFeature.StrongPixels] = strong;
            features[ResidualFeature.ActivePixels] = active;

            features[ResidualFeature.ShiftRatio] = interiorMass / (32 + bestShiftCost);
            features[ResidualFeature.ShiftGain] = max(0, interiorMass - bestShiftCost);
            features[ResidualFeature.RelativeContrastChange] =
                abs(tileRefContrast - tileActContrast) / (48 + minContrast);
            features[ResidualFeature.MassOverLowContrast] = mass / (24 + minContrast);
            features[ResidualFeature.MassOverHighContrast] = mass / (24 + maxContrast);
            features[ResidualFeature.ResidualPerCost] = residual / (64 + contrastCost);
            features[ResidualFeature.BiasPerCost] = bias / (32 + contrastCost);

            features[ResidualFeature.CoherentMass] = coherentMass;
            features[ResidualFeature.BrightnessImbalance] = imbalance;
            features[ResidualFeature.PeakPerPixel] = tilePeak / (4 + active);
            features[ResidualFeature.WeightedBias] = (bias * mass) / (8 + active);
            features[ResidualFeature.PeakEnergyShare] = (tilePeak * tilePeak) / (1 + mass);
            features[ResidualFeature.EnergyOverContrast] = (mass * mass) / (32 + tileRefContrast + tileActContrast);
            features[ResidualFeature.ChromaBias] = max(
                abs(tileRed - tileGreen),
                abs(tileGreen - tileBlue),
                abs(tileRed - tileBlue),
            );
            features[ResidualFeature.RelativeImbalance] = active > 5 ? imbalance / (8 + mass) : 0;

            // Pool each column independently over tiles containing active pixels.
            tileCount++;

            for (let j = 0; j < FEATURE_COUNT; j++) {
                const value = features[j];

                sum[j] += value;

                if (value > top[j]) {
                    second[j] = top[j];
                    top[j] = value;
                } else if (value > second[j]) {
                    second[j] = value;
                }
            }
        }
    }

    const output = new Float32Array(Pool.Summary + SUMMARY_SIZE);

    for (let j = 0; j < FEATURE_COUNT; j++) {
        output[Pool.Peak + j] = top[j];
        output[Pool.Second + j] = second[j];
        output[Pool.RelativeGap + j] = (top[j] - second[j]) / (1 + top[j]);
        output[Pool.Mean + j] = sum[j] / (tileCount || 1);
        output[Pool.PeakShare + j] = top[j] / (1 + sum[j]);
    }

    output.set(
        [
            changedPixels,
            activePixels,
            strongPixels,
            peak,
            total,
            sumSquares,
            total / (changedPixels || 1),
            sumSquares / (total || 1),
            chroma / (total || 1),
            grayPixels / (changedPixels || 1),
            flatPixels / (activePixels || 1),
            edgeMass,
            max(abs(red), abs(green), abs(blue)) / (total || 1),
            tileCount,
            strongPixels / (activePixels || 1),
            activePixels / (changedPixels || 1),
        ],
        Pool.Summary,
    );

    return output;
}
