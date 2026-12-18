import { RGBA_CHANNELS as PIXEL_BYTES } from "../../../../constants/png";
import { MIN_CHANNEL_DELTA } from "./constants";
import { channelNovelty, dominantChannel, lumaDelta } from "./channels";
import { updatePeak } from "./update-peak";
import type { Screenshot } from "../../../types";

// A local score provides a second line of evidence when one small foreground
// change is mixed with resampling noise from the rest of the screenshot.
const { abs, min, max, sqrt } = Math;

const TILE_SIZE = 16;
const MIN_EDGE_CONTRAST = 20;
const MIN_SHIFT_DELTA = 7;
const LOW_LUMA_DELTA = 1.6;
const ISOLATION_WEIGHT = 0.23; // Penalty per unit of change in the eight neighbors.
const MIN_STABLE_NEIGHBORS = 4;
const STRONG_DELTA = 32;

// Opposing changes in nearby pixels can indicate a shifted edge. Training
// counts weak opposition separately from a change on a stable background.
const LOW_OPPOSITION = { minDelta: 10, maxRatio: 0.25 } as const;
const STABLE_UNOPPOSED = { minNeighbors: 5, maxRatio: 0.1 } as const;
const UNOPPOSED = { minDelta: 9, maxOpposition: 3 } as const;

export const enum LocalFeature {
    Mass = 0,
    Peak = 1,
    Contrast = 2,
    Novelty = 3,
    RangeExcess = 4,
    Flat = 5,
    Solid = 6,
    Color = 7,
    ColorPeak = 8,
    Hue = 9,
    HuePeak = 10,
    SingleChannelMass = 11,
    Luma = 12,
    Opposing = 13,
    LowLumaChroma = 14,
    Energy = 15,
    Strong = 16,
    StableMass = 17,
    Isolated = 18,
    PeakNovelty = 19,
    ExcessOverGradient = 20,
    SharedDeltaMass = 21,
    IsolatedStrokeMass = 22,

    Horizontal = 23,
    Vertical = 24,
    ExactShiftMass = 25,
    Direction = 26,
    RepeatedDeltaMass = 27,
    MeanDelta = 28,
    ChangedPixels = 29,
    ShortSide = 30,
    LongSide = 31,
    Density = 32,
    Dominance = 33,
    Bias = 34,
    ColorBias = 35,
    ColorRate = 36,
    HueRate = 37,
    EnergyPerMass = 38,
    Diagonal = 39,
    PeakShare = 40,
    MoveFit = 41,
    Gain = 42,
    Subpixel = 43,
    SquaredDeltaSum = 44,
    Scale = 45,
    AspectRatio = 46,
    Interior = 47,
    Corner = 48,
    Sharp = 49,
    Border = 50,
    PeakRangeChange = 51,
    RangeChange = 52,
    Dark = 53,
    Light = 54,
    PeakSharedDeltaWeight = 55,
    Isolation = 56,
    CornerMass = 57,
    RelativeDelta = 58,
    Saturation = 59,
    Outward = 60,
    Fill = 61,
    Tone = 62,
    Unusual = 63,
    EdgeNoise = 64,
    SignedMoveY = 65,
    SignedMoveX = 66,
    EdgeInk = 67,
    PeakLowRangeDelta = 68,
    PeakStableEdgeDelta = 69,
    MassDensity = 70,
    Area = 71,
    Unique = 72,
    EdgeSlope = 73,

    BestShiftGain = 74,
    BestExactShiftMass = 75,
    ShiftImbalance = 76,
    PeakShiftEnergy = 77,
    ShiftGainRatio = 78,
    ExactShiftRatio = 79,
    SquaredGainPerMass = 80,
    ShiftImbalanceRatio = 81,

    UnopposedMass = 82,
    PeakInk = 83,
    PeakRangeExcess = 84,
    CrossAxisNovelty = 85,
    PolarityReversal = 86,
    AxisNovelty = 87,
    PeakPolarityReversal = 88,
    CrossAxisProduct = 89,
    PeakNetDelta = 90,
    LowOppositionMass = 91,
    LowLumaMass = 92,
    VerticalRangeCrossing = 93,
    VerticalInk = 94,
    HorizontalInk = 95,
    VerticalExcess = 96,
    Lightness = 97,
    WeightedNovelty = 98,
    AxisExcess = 99,
    LowContrastMass = 100,
    Anisotropy = 101,
    PeakStableDelta = 102,
    StableUnopposedMass = 103,
    FlatColor = 104,
    Line = 105,
    PeakUnopposedDelta = 106,
    PeakStableWeight = 107,
    Contour = 108,
    StableFlatMass = 109,
    CrossAxisMass = 110,
    PeakStableFlatDelta = 111,
    StableEdgeMass = 112,
    PureChroma = 113,
}

export const LOCAL_FEATURE_COUNT = LocalFeature.PureChroma + 1;

interface ShiftTotals {
    steps: number[];
    gain: Float64Array;
    exactMass: Float64Array;
    energy: Float64Array;
}

export function scanTiles(
    reference: Screenshot,
    actual: Screenshot,
    emit: (features: Float32Array, x: number, y: number) => void,
): void {
    // All tiles share the same scratch buffers. The consumer reads each one synchronously.
    const features = new Float32Array(LOCAL_FEATURE_COUNT);
    const stride = PIXEL_BYTES * reference.width;
    const steps = [-stride, stride, -PIXEL_BYTES, PIXEL_BYTES];
    const shifts: ShiftTotals = {
        steps,
        gain: new Float64Array(steps.length),
        exactMass: new Float64Array(steps.length),
        energy: new Float64Array(steps.length),
    };

    for (let y = 0; y < reference.height; y += TILE_SIZE) {
        for (let x = 0; x < reference.width; x += TILE_SIZE) {
            if (measureTile(reference, actual, x, y, features, shifts)) {
                emit(features, x, y);
            }
        }
    }
}

function measureTile(
    reference: Screenshot,
    actual: Screenshot,
    tileX: number,
    tileY: number,
    features: Float32Array,
    shifts: ShiftTotals,
): boolean {
    const { width, height, data: ref } = reference;
    const act = actual.data;
    const stride = PIXEL_BYTES * width;
    const endY = min(height, tileY + TILE_SIZE);
    const endX = min(width, tileX + TILE_SIZE);

    features.fill(0);
    shifts.gain.fill(0);
    shifts.exactMass.fill(0);
    shifts.energy.fill(0);

    let minX = TILE_SIZE,
        minY = TILE_SIZE,
        maxX = 0,
        maxY = 0;
    let momentX = 0,
        momentY = 0,
        momentXX = 0,
        momentXY = 0,
        momentYY = 0;
    let moveX = 0,
        moveY = 0;
    let redSum = 0,
        greenSum = 0,
        blueSum = 0,
        light = 0,
        dark = 0;
    let mass = 0,
        peak = 0,
        count = 0,
        sumSquares = 0;

    for (let y = tileY; y < endY; y++) {
        for (let x = tileX, i = y * stride + tileX * PIXEL_BYTES; x < endX; x++, i += PIXEL_BYTES) {
            const red = act[i] - ref[i];
            const green = act[i + 1] - ref[i + 1];
            const blue = act[i + 2] - ref[i + 2];
            const delta = max(abs(red), abs(green), abs(blue));

            if (delta < MIN_CHANNEL_DELTA) {
                continue;
            }

            // Use the strongest channel for all spatial comparisons. Ties favor green, then red.
            const channel = dominantChannel(red, green, delta);
            const center = i + channel;
            const value = act[center];

            mass += delta;
            peak = max(peak, delta);
            count++;
            sumSquares += delta * delta;
            redSum += red;
            greenSum += green;
            blueSum += blue;

            if (value > ref[center]) {
                light += delta;
            } else {
                dark += delta;
            }

            // Weight the positions of changed pixels by their channel delta.
            const localX = x - tileX;
            const localY = y - tileY;

            momentX += localX * delta;
            momentY += localY * delta;
            momentXX += localX * localX * delta;
            momentXY += localX * localY * delta;
            momentYY += localY * localY * delta;
            minX = min(minX, localX);
            maxX = max(maxX, localX);
            minY = min(minY, localY);
            maxY = max(maxY, localY);

            const interior = x > 0 && y > 0 && x < width - 1 && y < height - 1;
            const color = max(red, green, blue) - min(red, green, blue);

            addColorFeatures(features, red, green, blue, delta, color, interior);
            addNeighborhoodFeatures(features, reference, actual, x, y, channel, color);

            if (interior) {
                addAxisFeatures(features, ref, act, center, stride);

                if (delta >= MIN_SHIFT_DELTA) {
                    accumulateShifts(shifts, ref, act, center, delta);
                }
            }

            // A one-way shift only requires a neighbor on the reference side.
            const left = x > 0 ? max(0, delta - abs(ref[center - PIXEL_BYTES] - value)) : 0;
            const right = x + 1 < width ? max(0, delta - abs(ref[center + PIXEL_BYTES] - value)) : 0;
            const up = y > 0 ? max(0, delta - abs(ref[center - stride] - value)) : 0;
            const down = y + 1 < height ? max(0, delta - abs(ref[center + stride] - value)) : 0;
            const aligned = max(up, down, left, right);

            moveX += right - left;
            moveY += down - up;
            features[LocalFeature.MoveFit] += aligned;

            if (aligned >= delta - 1) {
                features[LocalFeature.ExactShiftMass] += delta;
            }
        }
    }

    if (!count) {
        return false;
    }

    features[LocalFeature.Mass] = mass;
    features[LocalFeature.Peak] = peak;
    features[LocalFeature.MeanDelta] = mass / count;
    features[LocalFeature.ChangedPixels] = count;
    features[LocalFeature.EnergyPerMass] = sumSquares / mass;
    features[LocalFeature.PeakShare] = peak / mass;
    features[LocalFeature.SquaredDeltaSum] = sumSquares;
    features[LocalFeature.Scale] = mass / max(1, features[LocalFeature.Contrast]);

    features[LocalFeature.Dominance] = max(light, dark);
    features[LocalFeature.Bias] = abs(light - dark) / mass;
    features[LocalFeature.ColorBias] = max(abs(redSum), abs(greenSum), abs(blueSum)) / mass;
    features[LocalFeature.ColorRate] = features[LocalFeature.Color] / mass;
    features[LocalFeature.HueRate] = features[LocalFeature.Hue] / mass;
    features[LocalFeature.Dark] = dark;
    features[LocalFeature.Light] = light;

    const spanX = maxX - minX + 1;
    const spanY = maxY - minY + 1;
    const covariance = mass * momentXY - momentX * momentY;
    const varianceX = mass * momentXX - momentX * momentX;
    const varianceY = mass * momentYY - momentY * momentY;

    features[LocalFeature.ShortSide] = min(spanX, spanY);
    features[LocalFeature.LongSide] = max(spanX, spanY);
    features[LocalFeature.Area] = spanX * spanY;
    features[LocalFeature.Density] = count / (spanX * spanY);
    features[LocalFeature.MassDensity] = mass / (spanX * spanY);
    features[LocalFeature.Diagonal] = abs(covariance) / sqrt(1 + varianceX * varianceY);
    features[LocalFeature.AspectRatio] = features[LocalFeature.ShortSide] / features[LocalFeature.LongSide];
    features[LocalFeature.Corner] =
        features[LocalFeature.Diagonal] * features[LocalFeature.AspectRatio] * features[LocalFeature.Bias];
    features[LocalFeature.CornerMass] = features[LocalFeature.Corner] * mass;

    features[LocalFeature.Horizontal] = abs(moveX);
    features[LocalFeature.Vertical] = abs(moveY);
    features[LocalFeature.Direction] = max(abs(moveX), abs(moveY)) / mass;
    features[LocalFeature.Gain] = features[LocalFeature.MoveFit] / mass;
    features[LocalFeature.Subpixel] = features[LocalFeature.Opposing] / mass;
    features[LocalFeature.SignedMoveY] = moveY / mass;
    features[LocalFeature.SignedMoveX] = moveX / mass;
    summarizeShifts(features, shifts, mass);

    return true;
}

function addColorFeatures(
    features: Float32Array,
    red: number,
    green: number,
    blue: number,
    delta: number,
    color: number,
    interior: boolean,
): void {
    const luma = lumaDelta(red, green, blue);
    const hue = max(0, color - min(abs(red), abs(green), abs(blue)));

    features[LocalFeature.Color] += color;
    updatePeak(features, LocalFeature.ColorPeak, color);
    features[LocalFeature.Hue] += hue;
    updatePeak(features, LocalFeature.HuePeak, hue);
    features[LocalFeature.Luma] += luma;

    if (abs(red) + abs(green) + abs(blue) - delta <= 2) {
        features[LocalFeature.SingleChannelMass] += delta;
    }

    if (delta > 4) {
        features[LocalFeature.Lightness] += luma;
    }

    if (color >= 4 && min(red, green, blue) < 0 && max(red, green, blue) > 0) {
        features[LocalFeature.Saturation] += color;
    }

    if (luma < LOW_LUMA_DELTA) {
        features[LocalFeature.LowLumaChroma] += color;
    }

    // The training scan excludes border pixels from these two chroma features.
    if (interior && color > 3) {
        if (luma < LOW_LUMA_DELTA) {
            features[LocalFeature.LowLumaMass] += delta;
        }

        if (luma < 2.5) {
            features[LocalFeature.PureChroma] += color;
        }
    }
}

// Scan the 3×3 neighborhood, clipped at the screenshot edges. Compare all
// neighbors on the center's dominant channel, even if a different channel
// changes most at the neighbor.
function addNeighborhoodFeatures(
    features: Float32Array,
    reference: Screenshot,
    actual: Screenshot,
    x: number,
    y: number,
    channel: number,
    color: number,
): void {
    const { width, height, data: ref } = reference;
    const act = actual.data;
    const stride = PIXEL_BYTES * width;
    const center = y * stride + x * PIXEL_BYTES + channel;
    const refCenter = ref[center];
    const actCenter = act[center];
    const signedDelta = actCenter - refCenter;
    const delta = abs(signedDelta);

    let refMin = refCenter,
        refMax = refCenter,
        actMin = actCenter,
        actMax = actCenter;
    let flat = 0,
        stable = 0,
        sharedDelta = 0,
        stableMatch = 0,
        edges = 0;
    let rise = 0,
        fall = 0,
        nearbyMass = 0,
        opposition = 0,
        contrast = 0,
        gradient = 0;

    const firstRow = y > 0 ? center - stride : center;
    const lastRow = y + 1 < height ? center + stride : center;
    const left = x > 0 ? PIXEL_BYTES : 0;
    const right = x + 1 < width ? PIXEL_BYTES : 0;

    for (let row = firstRow; row <= lastRow; row += stride) {
        for (let neighbor = row - left; neighbor <= row + right; neighbor += PIXEL_BYTES) {
            if (neighbor === center) {
                continue;
            }

            const refNeighbor = ref[neighbor];
            const actNeighbor = act[neighbor];
            const change = actNeighbor - refNeighbor;
            const refContrast = refNeighbor - refCenter;
            const actContrast = actNeighbor - actCenter;

            refMin = min(refMin, refNeighbor);
            refMax = max(refMax, refNeighbor);
            actMin = min(actMin, actNeighbor);
            actMax = max(actMax, actNeighbor);

            if (abs(change) < MIN_CHANNEL_DELTA) {
                stable++;
            }

            if (abs(change - signedDelta) <= 2) {
                sharedDelta++;
            }

            if (abs(change) <= 2 && (refNeighbor === refCenter || actNeighbor === actCenter)) {
                stableMatch++;
            }

            if (abs(refContrast) < 2 && abs(actContrast) < 2) {
                flat++;
            }

            if (change * signedDelta < 0) {
                opposition += abs(change);
            }

            // Isolation uses the strongest delta across RGB at each neighbor.
            const pixel = neighbor - channel;
            nearbyMass += max(
                abs(ref[pixel] - act[pixel]),
                abs(ref[pixel + 1] - act[pixel + 1]),
                abs(ref[pixel + 2] - act[pixel + 2]),
            );
            rise = max(rise, refContrast, actContrast);
            fall = max(fall, -refContrast, -actContrast);
            contrast = max(contrast, abs(refContrast), abs(actContrast));
            gradient += abs(change - signedDelta);

            if (abs(refContrast) >= MIN_EDGE_CONTRAST || abs(actContrast) >= MIN_EDGE_CONTRAST) {
                edges++;
            }
        }
    }

    // Novelty measures how far a value falls outside the other image's range.
    const novelty = channelNovelty(refCenter, actCenter, refMin, refMax, actMin, actMax);
    const smallerRange = min(refMax - refMin, actMax - actMin);
    const rangeChange = abs(actMax - actMin - (refMax - refMin));
    const isolation = max(0, delta - nearbyMass * ISOLATION_WEIGHT);

    features[LocalFeature.Novelty] += novelty;
    features[LocalFeature.WeightedNovelty] += novelty * delta;
    features[LocalFeature.Contrast] += contrast;
    features[LocalFeature.RangeExcess] += max(0, delta - 0.5 * smallerRange);
    features[LocalFeature.RangeChange] += rangeChange;
    features[LocalFeature.Opposing] += min(opposition, delta);
    features[LocalFeature.Energy] += (delta * delta) / max(8, contrast);
    features[LocalFeature.Isolated] += isolation;
    features[LocalFeature.ExcessOverGradient] += max(0, delta - gradient / 8);
    features[LocalFeature.RelativeDelta] += min(4, delta / max(1, contrast));
    features[LocalFeature.Outward] += max(0, delta - min(rise, fall));
    updatePeak(features, LocalFeature.PeakNovelty, novelty);
    updatePeak(features, LocalFeature.PeakRangeChange, rangeChange);
    updatePeak(features, LocalFeature.PeakSharedDeltaWeight, delta * sharedDelta);
    updatePeak(features, LocalFeature.Isolation, isolation);
    updatePeak(features, LocalFeature.EdgeSlope, delta / max(8, smallerRange));

    if (delta >= UNOPPOSED.minDelta && opposition <= UNOPPOSED.maxOpposition) {
        features[LocalFeature.UnopposedMass] += delta;
    }

    if (delta >= STRONG_DELTA) {
        features[LocalFeature.Strong] += delta;
    }

    if (contrast < 9) {
        features[LocalFeature.Flat] += delta;
    }

    if (contrast >= delta * 2) {
        features[LocalFeature.Sharp] += delta;
    }

    if (flat >= 2) {
        features[LocalFeature.Solid] += delta;
    }

    if (flat >= 4) {
        features[LocalFeature.Fill] += delta;
    }

    if (stable >= MIN_STABLE_NEIGHBORS) {
        features[LocalFeature.StableMass] += delta;
    }

    if (stable >= 6) {
        features[LocalFeature.IsolatedStrokeMass] += delta;
    }

    if (stable <= 1) {
        features[LocalFeature.Interior] += delta;
    }

    if (sharedDelta === 0) {
        features[LocalFeature.Unique] += delta;
    }

    if (sharedDelta >= 2) {
        features[LocalFeature.SharedDeltaMass] += delta;

        if (stable >= 1) {
            features[LocalFeature.Tone] += delta;
        }
    }

    if (sharedDelta > 0 && flat > 0) {
        features[LocalFeature.RepeatedDeltaMass] += delta;
    }

    if (stableMatch > 0 && flat > 0) {
        features[LocalFeature.Border] += delta;
    }

    if (edges >= 1 && smallerRange < 8) {
        features[LocalFeature.Unusual] += delta;
    }

    if (stable >= 3 && edges >= 1) {
        features[LocalFeature.EdgeNoise] += delta;
    }

    if (edges >= 2 && stableMatch >= 1) {
        features[LocalFeature.EdgeInk] += delta;
    }

    if (smallerRange < 12) {
        updatePeak(features, LocalFeature.PeakLowRangeDelta, delta);
    }

    if (stable >= 3 && edges >= 2) {
        updatePeak(features, LocalFeature.PeakStableEdgeDelta, delta);
    }

    // These measurements require a complete neighborhood.
    if (!x || !y || x + 1 === width || y + 1 === height) {
        return;
    }

    updatePeak(features, LocalFeature.PeakRangeExcess, max(0, delta - smallerRange));
    updatePeak(features, LocalFeature.PeakNetDelta, max(0, delta - opposition));
    updatePeak(features, LocalFeature.PeakUnopposedDelta, max(0, delta - smallerRange * 0.25 - opposition * 0.25));
    updatePeak(features, LocalFeature.PeakStableWeight, delta * stable);
    features[LocalFeature.Contour] += (delta * min(1, (stable + 1) / 6)) / (1 + opposition / delta);

    if (delta > LOW_OPPOSITION.minDelta && opposition < LOW_OPPOSITION.maxRatio * delta) {
        features[LocalFeature.LowOppositionMass] += delta;
    }

    if (contrast < delta + 3) {
        features[LocalFeature.LowContrastMass] += delta;
    }

    if (stable >= STABLE_UNOPPOSED.minNeighbors && opposition <= delta * STABLE_UNOPPOSED.maxRatio) {
        features[LocalFeature.StableUnopposedMass] += delta;
    }

    if (flat >= 1) {
        features[LocalFeature.FlatColor] += color;
    }

    if (smallerRange <= 2 && stable >= 2) {
        features[LocalFeature.StableFlatMass] += delta;
    }

    if (smallerRange < 10 && stable >= 2) {
        updatePeak(features, LocalFeature.PeakStableFlatDelta, delta);
    }

    if (stable >= MIN_STABLE_NEIGHBORS) {
        updatePeak(features, LocalFeature.PeakStableDelta, delta);

        if (flat === 0) {
            features[LocalFeature.StableEdgeMass] += delta;
        }
    }
}

// Separately check the two vertical and two horizontal neighbors for a new
// stroke or a reversal from dark-on-light to light-on-dark (and vice versa).
function addAxisFeatures(features: Float32Array, ref: Buffer, act: Buffer, center: number, stride: number): void {
    const left = center - PIXEL_BYTES;
    const right = center + PIXEL_BYTES;
    const up = center - stride;
    const down = center + stride;
    const refCenter = ref[center];
    const actCenter = act[center];
    const signedDelta = actCenter - refCenter;
    const delta = abs(signedDelta);

    const refVerticalMin = min(ref[up], ref[down]);
    const refVerticalMax = max(ref[up], ref[down]);
    const actVerticalMin = min(act[up], act[down]);
    const actVerticalMax = max(act[up], act[down]);
    const refHorizontalMin = min(ref[left], ref[right]);
    const refHorizontalMax = max(ref[left], ref[right]);
    const actHorizontalMin = min(act[left], act[right]);
    const actHorizontalMax = max(act[left], act[right]);

    const vertical = channelNovelty(
        refCenter,
        actCenter,
        refVerticalMin,
        refVerticalMax,
        actVerticalMin,
        actVerticalMax,
    );
    const horizontal = channelNovelty(
        refCenter,
        actCenter,
        refHorizontalMin,
        refHorizontalMax,
        actHorizontalMin,
        actHorizontalMax,
    );
    const reversal = max(
        0,
        min(refVerticalMin - refCenter, actCenter - actVerticalMax),
        min(refCenter - refVerticalMax, actVerticalMin - actCenter),
        min(refHorizontalMin - refCenter, actCenter - actHorizontalMax),
        min(refCenter - refHorizontalMax, actHorizontalMin - actCenter),
    );

    const line = max(
        abs(ref[left] - act[left] + ref[right] - act[right] - signedDelta),
        abs(ref[up] - act[up] + ref[down] - act[down] - signedDelta),
    );
    const verticalInk = min(delta, vertical);
    const horizontalInk = min(delta, horizontal);
    const crossAxis = min(verticalInk, horizontalInk);
    const maxRange = max(
        refVerticalMax - refVerticalMin,
        actVerticalMax - actVerticalMin,
        refHorizontalMax - refHorizontalMin,
        actHorizontalMax - actHorizontalMin,
    );

    updatePeak(features, LocalFeature.PeakInk, crossAxis);
    updatePeak(features, LocalFeature.PeakPolarityReversal, reversal);
    updatePeak(features, LocalFeature.CrossAxisProduct, verticalInk * horizontalInk);
    updatePeak(features, LocalFeature.Line, line);
    features[LocalFeature.CrossAxisNovelty] += crossAxis;
    features[LocalFeature.PolarityReversal] += reversal;
    features[LocalFeature.AxisNovelty] += max(verticalInk, horizontalInk);
    features[LocalFeature.VerticalInk] += verticalInk;
    features[LocalFeature.HorizontalInk] += horizontalInk;
    features[LocalFeature.VerticalExcess] += max(
        0,
        delta - (refVerticalMax - refVerticalMin) - (actVerticalMax - actVerticalMin),
    );
    features[LocalFeature.AxisExcess] += max(0, delta - maxRange);
    features[LocalFeature.Anisotropy] += abs(verticalInk - horizontalInk);

    if (crossAxis > 0) {
        features[LocalFeature.CrossAxisMass] += delta;
    }

    if (
        (actCenter > refVerticalMax && refCenter < refVerticalMin) ||
        (actCenter < refVerticalMin && refCenter > refVerticalMax)
    ) {
        features[LocalFeature.VerticalRangeCrossing] += delta;
    }
}

// A shift explains the change only if both screenshots match in opposite directions.
function accumulateShifts(shifts: ShiftTotals, ref: Buffer, act: Buffer, center: number, delta: number): void {
    for (let i = 0; i < shifts.steps.length; i++) {
        const step = shifts.steps[i];
        const forward = abs(act[center] - ref[center + step]);
        const backward = abs(ref[center] - act[center - step]);
        const gain = max(0, delta - forward - backward);

        shifts.gain[i] += gain;
        shifts.energy[i] += gain * gain;

        if (forward < MIN_CHANNEL_DELTA && backward < MIN_CHANNEL_DELTA) {
            shifts.exactMass[i] += delta;
        }
    }
}

function summarizeShifts(features: Float32Array, shifts: ShiftTotals, mass: number): void {
    const [up, down, left, right] = shifts.gain;
    const best = max(up, down, left, right);
    const { exactMass, energy } = shifts;
    const exact = max(exactMass[0], exactMass[1], exactMass[2], exactMass[3]);

    features[LocalFeature.BestShiftGain] = best;
    features[LocalFeature.BestExactShiftMass] = exact;
    features[LocalFeature.ShiftImbalance] = max(abs(up - down), abs(left - right));
    features[LocalFeature.PeakShiftEnergy] = max(energy[0], energy[1], energy[2], energy[3]);
    features[LocalFeature.ShiftGainRatio] = best / mass;
    features[LocalFeature.ExactShiftRatio] = exact / mass;
    features[LocalFeature.SquaredGainPerMass] = (best * best) / mass;
    features[LocalFeature.ShiftImbalanceRatio] = features[LocalFeature.ShiftImbalance] / mass;
}
