import { RGBA_CHANNELS as PIXEL_BYTES } from "../../../../constants/png";
import { margin } from "../../../tree-format";
import { channelNovelty, dominantChannel } from "./channels";
import { MISSING_SCORE, STRONG_SCORE } from "./constants";
import type { Forest } from "../../../tree-format";
import type { Screenshot } from "../../../types";

const { min, max, abs, sqrt } = Math;
const SCAN_STEP = 5;
const MIN_CENTER_DELTA = 18;
const FLAT_CONTRAST = 3;
const LOW_CONTRAST = 12;
const QUIET_DELTA = 4;
const STRONG_DELTA = 20;
const ERROR_SMOOTHING = 12;
const NO_MATCH_DISTANCE = 1e6;

const INNER_RADIUS = 1;
const OUTER_RADIUS = 3;

// The outer motion fit accumulates more pixels, so training used stronger damping.
const RINGS = [
    { radius: INNER_RADIUS, regularization: 160 },
    { radius: OUTER_RADIUS, regularization: 1000 },
] as const;
const SCAN_MARGIN = OUTER_RADIUS + 1; // Gradients read one pixel beyond the outer ring.

const CENTER_FEATURES = 12;
const RING_FEATURES = 66;
const INK_FEATURES = CENTER_FEATURES + RINGS.length * RING_FEATURES;
const TOP_SCORES = 6;
const SUMMARY_SIZE = 10;
const PADDING = 4;

// Average the centered differences of the two screenshots along one axis.
function meanGradient(ref: Buffer, act: Buffer, index: number, step: number): number {
    return (ref[index + step] - ref[index - step] + act[index + step] - act[index - step]) / 4;
}

// Measure whether a local extremum can be explained by displacement in
// the same color space. A foreground stroke can violate the local color
// range even when its total energy is small compared with the whole photo.
export function measureInk(
    reference: Screenshot,
    actual: Screenshot,
    x: number,
    y: number,
    features: Float64Array,
): void {
    const ref = reference.data,
        act = actual.data,
        width = reference.width,
        stride = PIXEL_BYTES * width,
        center = (y * width + x) * PIXEL_BYTES;

    const redDelta = act[center] - ref[center],
        greenDelta = act[center + 1] - ref[center + 1],
        blueDelta = act[center + 2] - ref[center + 2];

    const peakDelta = max(abs(redDelta), abs(greenDelta), abs(blueDelta)),
        squaredDelta = redDelta * redDelta + greenDelta * greenDelta + blueDelta * blueDelta;

    const refChroma =
            max(ref[center], ref[center + 1], ref[center + 2]) - min(ref[center], ref[center + 1], ref[center + 2]),
        actChroma =
            max(act[center], act[center + 1], act[center + 2]) - min(act[center], act[center + 1], act[center + 2]);

    features.fill(0);
    features.set([
        peakDelta,
        squaredDelta,
        max(redDelta, greenDelta, blueDelta) - min(redDelta, greenDelta, blueDelta),
        abs(redDelta + greenDelta + blueDelta) / peakDelta,
        min(refChroma, actChroma),
        max(refChroma, actChroma),
        abs(refChroma - actChroma),
        min(refChroma, actChroma) / (1 + max(refChroma, actChroma)),
        min(ref[center], act[center]),
        max(ref[center], act[center]),
        min(ref[center], act[center], 255 - ref[center], 255 - act[center]),
        min(ref[center + 1], act[center + 1], 255 - ref[center + 1], 255 - act[center + 1]),
    ]);

    // The second motion fit includes both rings. Only the other measurements reset.
    let gradientXX = 0,
        gradientXY = 0,
        gradientYY = 0,
        deltaGradientX = 0,
        deltaGradientY = 0,
        deltaEnergy = 0;

    const dominantIndex = center + dominantChannel(redDelta, greenDelta, peakDelta);

    for (let ring = 0; ring < RINGS.length; ring++) {
        const { radius, regularization } = RINGS[ring];
        const excludedRadius = ring === 0 ? 0 : INNER_RADIUS;

        let refMin = 255,
            actMin = 255,
            refMax = 0,
            actMax = 0;
        let refContrastSum = 0,
            actContrastSum = 0,
            refFlatCount = 0,
            actFlatCount = 0,
            refLowContrastCount = 0,
            actLowContrastCount = 0;

        let deltaSum = 0,
            ringPeak = 0,
            quietCount = 0,
            strongCount = 0;
        let opposingDotSum = 0,
            dotSum = 0,
            absDotSum = 0,
            deltaDistanceSum = 0;
        let channelSpreadSum = 0,
            greenDeltaSum = 0,
            greenDeviationSum = 0,
            redGreenContrastSum = 0;

        let bestJointDistance = NO_MATCH_DISTANCE,
            worstNearestDistance = 0,
            bestRefDistance = NO_MATCH_DISTANCE,
            bestActDistance = NO_MATCH_DISTANCE;
        let bestRefError = squaredDelta,
            bestActError = squaredDelta,
            bestMaxError = squaredDelta,
            bestSumError = squaredDelta;

        for (let offsetY = -radius; offsetY <= radius; offsetY++) {
            for (let offsetX = -radius; offsetX <= radius; offsetX++) {
                // Skip the center for the first ring and the entire inner square for the second.
                if (abs(offsetY) <= excludedRadius && abs(offsetX) <= excludedRadius) {
                    continue;
                }

                const offset = offsetY * stride + offsetX * PIXEL_BYTES,
                    neighbor = center + offset,
                    neighborRed = act[neighbor] - ref[neighbor],
                    neighborGreen = act[neighbor + 1] - ref[neighbor + 1],
                    neighborBlue = act[neighbor + 2] - ref[neighbor + 2],
                    neighborPeak = max(abs(neighborRed), abs(neighborGreen), abs(neighborBlue));

                // Measure contrast on the channel with the largest change at the center.
                const refValue = ref[dominantIndex + offset],
                    actValue = act[dominantIndex + offset],
                    refContrast = abs(refValue - ref[dominantIndex]),
                    actContrast = abs(actValue - act[dominantIndex]);

                refMin = min(refMin, refValue);
                refMax = max(refMax, refValue);
                actMin = min(actMin, actValue);
                actMax = max(actMax, actValue);
                refContrastSum += refContrast;
                actContrastSum += actContrast;
                refFlatCount += Number(refContrast < FLAT_CONTRAST);
                actFlatCount += Number(actContrast < FLAT_CONTRAST);
                refLowContrastCount += Number(refContrast < LOW_CONTRAST);
                actLowContrastCount += Number(actContrast < LOW_CONTRAST);

                deltaSum += neighborPeak;
                ringPeak = max(ringPeak, neighborPeak);
                quietCount += Number(neighborPeak < QUIET_DELTA);
                strongCount += Number(neighborPeak >= STRONG_DELTA);

                // A negative dot product means the neighboring color moved in the opposite direction.
                const dot = redDelta * neighborRed + greenDelta * neighborGreen + blueDelta * neighborBlue;

                opposingDotSum += max(0, -dot);
                dotSum += dot;
                absDotSum += abs(dot);
                channelSpreadSum +=
                    max(neighborRed, neighborGreen, neighborBlue) - min(neighborRed, neighborGreen, neighborBlue);
                deltaDistanceSum +=
                    abs(neighborRed - redDelta) + abs(neighborGreen - greenDelta) + abs(neighborBlue - blueDelta);
                greenDeltaSum += abs(neighborGreen);
                greenDeviationSum += abs(neighborRed - neighborGreen) + abs(neighborBlue - neighborGreen);
                redGreenContrastSum += max(
                    abs(ref[neighbor + 1] - ref[neighbor]),
                    abs(act[neighbor + 1] - act[neighbor]),
                );

                let refDistance = 0,
                    actDistance = 0,
                    refProjection = 0,
                    actProjection = 0,
                    refEdgeEnergy = 0,
                    actEdgeEnergy = 0;

                // Compare opposite sides of the center for the forward and reverse edge fits.
                for (let channel = 0; channel < 3; channel++) {
                    const index = neighbor + channel,
                        delta = act[center + channel] - ref[center + channel],
                        refEdge = ref[index] - ref[center + channel],
                        actEdge = act[center + channel] - act[center + channel - offset];

                    refDistance += abs(ref[index] - act[center + channel]);
                    actDistance += abs(act[index] - ref[center + channel]);
                    refEdgeEnergy += refEdge * refEdge;
                    actEdgeEnergy += actEdge * actEdge;
                    refProjection += delta * refEdge;
                    actProjection += delta * actEdge;

                    const gx = meanGradient(ref, act, index, PIXEL_BYTES),
                        gy = meanGradient(ref, act, index, stride);

                    const neighborDelta = act[index] - ref[index];

                    gradientXX += gx * gx;
                    gradientYY += gy * gy;
                    gradientXY += gx * gy;
                    deltaGradientX += neighborDelta * gx;
                    deltaGradientY += neighborDelta * gy;
                    deltaEnergy += neighborDelta * neighborDelta;
                }

                bestJointDistance = min(bestJointDistance, max(refDistance, actDistance));
                bestRefDistance = min(bestRefDistance, refDistance);
                bestActDistance = min(bestActDistance, actDistance);
                worstNearestDistance = max(worstNearestDistance, min(refDistance, actDistance));

                // Fit the center delta as a fraction of each edge and retain the least residual energy.
                const refWeight = min(1, max(0, refProjection / (1 + refEdgeEnergy))),
                    actWeight = min(1, max(0, actProjection / (1 + actEdgeEnergy)));

                const refError = squaredDelta - 2 * refWeight * refProjection + refWeight * refWeight * refEdgeEnergy,
                    actError = squaredDelta - 2 * actWeight * actProjection + actWeight * actWeight * actEdgeEnergy;

                bestRefError = min(bestRefError, refError);
                bestActError = min(bestActError, actError);
                bestMaxError = min(bestMaxError, max(refError, actError));
                bestSumError = min(bestSumError, refError + actError);
            }
        }

        const novelty = channelNovelty(ref[dominantIndex], act[dominantIndex], refMin, refMax, actMin, actMax);

        // Solve the regularized 2D motion fit, then predict the center delta from its gradient.
        const determinant = (gradientXX + regularization) * (gradientYY + regularization) - gradientXY * gradientXY;

        const motionX = (deltaGradientX * (gradientYY + regularization) - deltaGradientY * gradientXY) / determinant,
            motionY = (deltaGradientY * (gradientXX + regularization) - deltaGradientX * gradientXY) / determinant;

        let centerError = 0;

        for (let index = center; index < center + 3; index++) {
            const gx = meanGradient(ref, act, index, PIXEL_BYTES),
                gy = meanGradient(ref, act, index, stride);

            centerError += abs(act[index] - ref[index] - gx * motionX - gy * motionY);
        }

        const minContrast = min(refContrastSum, actContrastSum),
            maxContrast = max(refContrastSum, actContrastSum),
            explainedFraction = (deltaGradientX * motionX + deltaGradientY * motionY) / (deltaEnergy + 1);

        features.set(
            [
                // Center contrast and changes in the surrounding pixels.
                min(refFlatCount, actFlatCount),
                max(refFlatCount, actFlatCount),
                abs(refFlatCount - actFlatCount),
                min(refLowContrastCount, actLowContrastCount),
                max(refLowContrastCount, actLowContrastCount),
                abs(refLowContrastCount - actLowContrastCount),
                minContrast,
                maxContrast,
                abs(refContrastSum - actContrastSum),
                minContrast / (1 + maxContrast),
                deltaSum,
                ringPeak,
                quietCount,
                strongCount,
                opposingDotSum,
                dotSum,
                absDotSum,
                deltaDistanceSum,
                channelSpreadSum,
                greenDeltaSum,
                greenDeviationSum,
                redGreenContrastSum,
                abs(dotSum) / (1 + absDotSum),
                opposingDotSum / (1 + absDotSum),
                abs(dotSum) / (1 + squaredDelta),
                abs(dotSum + squaredDelta) / (1 + absDotSum),
                greenDeviationSum / (1 + deltaSum),
                channelSpreadSum / (1 + deltaSum),
                deltaSum / peakDelta,
                ringPeak / peakDelta,
                minContrast / peakDelta,
                maxContrast / peakDelta,

                // Cross-image color matches, edge fit and colors outside the opposite ring's range.
                bestJointDistance,
                worstNearestDistance,
                min(bestRefDistance, bestActDistance),
                max(bestRefDistance, bestActDistance),
                bestJointDistance / peakDelta,
                max(bestRefDistance, bestActDistance) / peakDelta,
                min(bestRefError, bestActError) / squaredDelta,
                max(bestRefError, bestActError) / squaredDelta,
                bestMaxError / squaredDelta,
                bestSumError / squaredDelta,
                novelty,
                novelty / peakDelta,
                novelty / (1 + min(refMax - refMin, actMax - actMin)),
                min(refMin, actMin),
                max(refMax, actMax),
                min(refMax - refMin, actMax - actMin),
                max(refMax - refMin, actMax - actMin),

                // Motion fit and residuals normalized by local contrast and change.
                max(abs(motionX), abs(motionY)),
                min(abs(motionX), abs(motionY)),
                explainedFraction,
                centerError,
                centerError / peakDelta,
                centerError / (ERROR_SMOOTHING + minContrast),
                centerError / (ERROR_SMOOTHING + deltaSum),
                centerError * explainedFraction,
                peakDelta / (1 + minContrast),
                peakDelta / (1 + maxContrast),
                peakDelta / (1 + deltaSum),
                peakDelta / (1 + channelSpreadSum),
                peakDelta / (1 + greenDeviationSum),
                sqrt(deltaEnergy) / (peakDelta + 1),
                redGreenContrastSum / (1 + greenDeltaSum),
                abs(refContrastSum - actContrastSum) / (1 + minContrast),
                centerError / (1 + maxContrast),
            ],
            CENTER_FEATURES + RING_FEATURES * ring,
        );
    }
}

// Center a small window at the strongest change in each 5x5 neighborhood.
export function scanInkCenters(
    reference: Screenshot,
    actual: Screenshot,
    emit: (x: number, y: number, peak: number) => void,
    step = SCAN_STEP,
): void {
    const ref = reference.data,
        act = actual.data,
        width = reference.width,
        height = reference.height;

    for (let y0 = SCAN_MARGIN; y0 < height - SCAN_MARGIN; y0 += step) {
        for (let x0 = SCAN_MARGIN; x0 < width - SCAN_MARGIN; x0 += step) {
            let peak = 0,
                peakX = 0,
                peakY = 0;

            for (let y = y0; y < min(y0 + step, height - SCAN_MARGIN); y++) {
                for (
                    let x = x0, i = (y * width + x) * PIXEL_BYTES;
                    x < min(x0 + step, width - SCAN_MARGIN);
                    x++, i += PIXEL_BYTES
                ) {
                    const delta = max(abs(ref[i] - act[i]), abs(ref[i + 1] - act[i + 1]), abs(ref[i + 2] - act[i + 2]));

                    if (delta > peak) {
                        peak = delta;
                        peakX = x;
                        peakY = y;
                    }
                }
            }

            if (peak >= MIN_CENTER_DELTA) {
                emit(peakX, peakY, peak);
            }
        }
    }
}

export function inkFeatures(model: Forest, reference: Screenshot, actual: Screenshot): Float32Array {
    const features = new Float64Array(INK_FEATURES);
    // The training layout also overwrites four window columns with zeros.
    const stats = new Float32Array(TOP_SCORES + SUMMARY_SIZE + PADDING);

    let count = 0,
        sum = 0,
        sumSquares = 0,
        positive = 0,
        strong = 0;

    stats.fill(MISSING_SCORE, 0, TOP_SCORES);

    scanInkCenters(reference, actual, (x, y) => {
        measureInk(reference, actual, x, y, features);

        const score = margin(model, features);

        count++;
        sum += score;
        sumSquares += score * score;
        positive += Number(score > 0);
        strong += Number(score > STRONG_SCORE);

        for (let i = 0; i < TOP_SCORES; i++) {
            if (score > stats[i]) {
                for (let j = TOP_SCORES - 1; j > i; j--) {
                    stats[j] = stats[j - 1];
                }

                stats[i] = score;
                break;
            }
        }
    });

    const [best, second, , , fifth] = stats;

    stats.set(
        [
            count,
            sum / (count || 1),
            sumSquares / (count || 1),
            positive,
            positive / (count || 1),
            strong,
            strong / (count || 1),
            best - second,
            best - sum / (count || 1),
            best - fifth,
        ],
        TOP_SCORES,
    );

    return stats;
}
