import { RGBA_CHANNELS as PIXEL_BYTES } from "../../../../constants/png";
import { MIN_CHANNEL_DELTA } from "./constants";
import { updatePeak } from "./update-peak";

import type { Screenshot } from "../../../types";

const { abs, min, max, sqrt } = Math;
export const WINDOW_SIZE = 8;
const CONTEXT_RADIUS = 2;
const CONTEXT_SIZE = WINDOW_SIZE + 2 * CONTEXT_RADIUS;

// The context fit only uses active pixels.
const MIN_CONTEXT_PEAK = 12;
const MIN_CONTEXT_MASS = 48;
const DAMPING_PER_PIXEL = 80;

export const enum ContextFeature {
    ChromaDelta = 0,
    HigherChroma = 1,
    LowerChroma = 2,
    ChromaGap = 3,
    PerpendicularError = 4,
    LaplacianDelta = 5,
    LaplacianSum = 6,
    QuarterResidual = 7,
    HalfResidual = 8,
    HigherGradient = 9,
    LowerGradient = 10,
    GradientDelta = 11,
    HigherLaplacian = 12,
    LowerLaplacian = 13,
    SignedGradientGap = 14,
    SignedLaplacianGap = 15,
    ExcessOverHighGradient = 16,
    ExcessOverLowGradient = 17,
    LaplacianReversal = 18,
    ExcessLaplacian = 19,
    RelativePerpendicularError = 20,
    RelativeGradientDelta = 21,
    RelativeLaplacianDelta = 22,
    DeltaOverGradient = 23,
    ResidualOverLowGradient = 24,
    ResidualOverHighGradient = 25,
    WeightedPerpendicularError = 26,
    AbsoluteDelta = 27,
    Ink = 28,
    InkOverChroma = 29,
    InkOverChromaDelta = 30,
    RelativeChromaGap = 31,
    InkEnergy = 32,
    RelativeLaplacianError = 33,
    LaplacianGap = 34,
    LowChromaMass = 35,
    NeutralMass = 36,
    GradientMagnitude = 37,
    Energy = 38,
    WeightedLaplacianError = 39,

    PeakDelta = 40,
    PeakPerpendicularError = 41,
    PeakQuarterResidual = 42,
    PeakLaplacianDelta = 43,
    PeakDeltaOverGradient = 44,
    PeakResidualOverLowGradient = 45,
    PeakResidualOverHighGradient = 46,
    PeakRelativeGradientDelta = 47,
    PeakRelativeLaplacianDelta = 48,
    PeakRelativeLaplacianError = 49,
    PeakWeightedError = 50,
    PeakAbsoluteDeltaRatio = 51,
    PeakExcessOverGradient = 52,
    PeakLaplacianGap = 53,
    PeakInkOverChroma = 54,
    PeakChromaGap = 55,
    PeakInkOverChromaDelta = 56,
    PeakWeightedLaplacianError = 57,

    ChangedPixels = 58,
    Mass = 59,
    MeanDelta = 60,
    BiasShare = 62,
    MaxShift = 63,
    MinShift = 64,
    Fit = 65,
    AxisFit = 66,
    UnexplainedMass = 68,
    UnexplainedPeak = 70,
    Normalized = 72,
    // Normalize only the sums, which end just before PeakDelta.
    Count = Normalized + PeakDelta,
}

const CONTEXT_SUM_COUNT = ContextFeature.PeakDelta;

// On a textured surface displacement and color change are correlated. Fit
// motion jointly to RGB, then compare local contrast and unexplained energy.
export function measureContext(
    reference: Screenshot,
    actual: Screenshot,
    windowX: number,
    windowY: number,
    features: Float64Array,
): void {
    const { width, height, data: a } = reference;
    const b = actual.data;
    const stride = PIXEL_BYTES * width;
    const x0 = windowX - CONTEXT_RADIUS;
    const y0 = windowY - CONTEXT_RADIUS;

    let count = 0,
        mass = 0,
        energy = 0,
        xx = 0,
        xy = 0,
        yy = 0,
        projectionX = 0,
        projectionY = 0,
        redSum = 0,
        greenSum = 0,
        blueSum = 0;

    // Leave a one-pixel border for the gradient and Laplacian samples.
    const endY = min(height - 1, y0 + CONTEXT_SIZE),
        endX = min(width - 1, x0 + CONTEXT_SIZE);

    for (let y = max(y0, 1); y < endY; y++) {
        for (let x = max(x0, 1), i = y * stride + x * PIXEL_BYTES; x < endX; x++, i += PIXEL_BYTES) {
            const redDelta = b[i] - a[i],
                greenDelta = b[i + 1] - a[i + 1],
                blueDelta = b[i + 2] - a[i + 2];

            const delta = max(abs(redDelta), abs(greenDelta), abs(blueDelta));

            if (delta < MIN_CHANNEL_DELTA) {
                continue;
            }

            const chromaDelta = max(redDelta, greenDelta, blueDelta) - min(redDelta, greenDelta, blueDelta),
                refChroma = max(a[i], a[i + 1], a[i + 2]) - min(a[i], a[i + 1], a[i + 2]),
                actChroma = max(b[i], b[i + 1], b[i + 2]) - min(b[i], b[i + 1], b[i + 2]);

            let pixelProjectionX = 0,
                pixelProjectionY = 0,
                gradientX2 = 0,
                gradientY2 = 0,
                pixelEnergy = 0,
                laplacianDelta = 0,
                laplacianSum = 0,
                quarterResidual = 0,
                halfResidual = 0,
                absoluteDelta = 0,
                refLaplacian = 0,
                actLaplacian = 0,
                refGradient = 0,
                actGradient = 0,
                gradientDelta = 0;

            count++;
            mass += delta;
            redSum += redDelta;
            greenSum += greenDelta;
            blueSum += blueDelta;

            for (let k = i; k < i + 3; k++) {
                const refValue = a[k],
                    actValue = b[k],
                    signedDelta = actValue - refValue;

                const refDx = a[k + PIXEL_BYTES] - a[k - PIXEL_BYTES],
                    refDy = a[k + stride] - a[k - stride],
                    actDx = b[k + PIXEL_BYTES] - b[k - PIXEL_BYTES],
                    actDy = b[k + stride] - b[k - stride];

                const gx = (refDx + actDx) * 0.25,
                    gy = (refDy + actDy) * 0.25;

                xx += gx * gx;
                yy += gy * gy;
                xy += gx * gy;
                projectionX += signedDelta * gx;
                projectionY += signedDelta * gy;
                pixelProjectionX += signedDelta * gx;
                pixelProjectionY += signedDelta * gy;
                gradientX2 += gx * gx;
                gradientY2 += gy * gy;
                pixelEnergy += signedDelta * signedDelta;

                const refCurvature =
                        4 * refValue - a[k + PIXEL_BYTES] - a[k - PIXEL_BYTES] - a[k + stride] - a[k - stride],
                    actCurvature =
                        4 * actValue - b[k + PIXEL_BYTES] - b[k - PIXEL_BYTES] - b[k + stride] - b[k - stride];

                refLaplacian += abs(refCurvature);
                actLaplacian += abs(actCurvature);
                laplacianDelta += abs(refCurvature - actCurvature);
                laplacianSum += abs(refCurvature + actCurvature);
                refGradient += abs(refDx) + abs(refDy);
                actGradient += abs(actDx) + abs(actDy);
                gradientDelta += abs(refDx - actDx) + abs(refDy - actDy);
                quarterResidual += abs(signedDelta - 0.25 * (actCurvature - refCurvature));
                halfResidual += abs(signedDelta - 0.5 * (actCurvature - refCurvature));
                absoluteDelta += abs(signedDelta);
            }

            energy += pixelEnergy;

            // Project the RGB change onto the better of the two motion axes.
            const explainedEnergy = max(
                (pixelProjectionX * pixelProjectionX) / (1 + gradientX2),
                (pixelProjectionY * pixelProjectionY) / (1 + gradientY2),
            );
            const perpendicularError = sqrt(max(0, pixelEnergy - explainedEnergy));
            const ink = abs(redDelta + greenDelta + blueDelta) / 3;

            const highChroma = max(refChroma, actChroma),
                lowChroma = min(refChroma, actChroma);

            const highGradient = max(refGradient, actGradient),
                lowGradient = min(refGradient, actGradient),
                highLaplacian = max(refLaplacian, actLaplacian),
                lowLaplacian = min(refLaplacian, actLaplacian);

            features[ContextFeature.ChromaDelta] += chromaDelta;
            features[ContextFeature.HigherChroma] += highChroma;
            features[ContextFeature.LowerChroma] += lowChroma;
            features[ContextFeature.ChromaGap] += abs(refChroma - actChroma);
            features[ContextFeature.PerpendicularError] += perpendicularError;
            features[ContextFeature.LaplacianDelta] += laplacianDelta;
            features[ContextFeature.LaplacianSum] += laplacianSum;
            features[ContextFeature.QuarterResidual] += quarterResidual;
            features[ContextFeature.HalfResidual] += halfResidual;
            features[ContextFeature.HigherGradient] += highGradient;
            features[ContextFeature.LowerGradient] += lowGradient;
            features[ContextFeature.GradientDelta] += gradientDelta;
            features[ContextFeature.HigherLaplacian] += highLaplacian;
            features[ContextFeature.LowerLaplacian] += lowLaplacian;
            features[ContextFeature.SignedGradientGap] += refGradient - actGradient;
            features[ContextFeature.SignedLaplacianGap] += refLaplacian - actLaplacian;
            features[ContextFeature.ExcessOverHighGradient] += max(0, absoluteDelta - highGradient * 0.5);
            features[ContextFeature.ExcessOverLowGradient] += max(0, absoluteDelta - lowGradient * 0.5);
            features[ContextFeature.LaplacianReversal] += max(0, laplacianDelta - laplacianSum);
            features[ContextFeature.ExcessLaplacian] += max(0, laplacianDelta - lowLaplacian);

            // Training used different offsets to damp ratios on flat or low-contrast patches.
            features[ContextFeature.RelativePerpendicularError] += perpendicularError / (6 + absoluteDelta);
            features[ContextFeature.RelativeGradientDelta] += gradientDelta / (24 + highGradient);
            features[ContextFeature.RelativeLaplacianDelta] += laplacianDelta / (24 + laplacianSum);
            features[ContextFeature.DeltaOverGradient] += delta / (12 + highGradient);
            features[ContextFeature.ResidualOverLowGradient] += quarterResidual / (40 + lowGradient);
            features[ContextFeature.ResidualOverHighGradient] += quarterResidual / (40 + highGradient);
            features[ContextFeature.WeightedPerpendicularError] +=
                (min(absoluteDelta, perpendicularError) * delta) / (24 + lowGradient);
            features[ContextFeature.AbsoluteDelta] += absoluteDelta;
            features[ContextFeature.Ink] += ink;
            features[ContextFeature.InkOverChroma] += ink / (5 + lowChroma);
            features[ContextFeature.InkOverChromaDelta] += ink / (5 + chromaDelta);
            features[ContextFeature.RelativeChromaGap] += abs(refChroma - actChroma) / (5 + lowChroma);
            features[ContextFeature.InkEnergy] += (ink * ink) / (15 + highChroma);
            features[ContextFeature.RelativeLaplacianError] += laplacianDelta / (15 + lowLaplacian);
            features[ContextFeature.LaplacianGap] += abs(refLaplacian - actLaplacian);

            if (lowChroma < 8) {
                features[ContextFeature.LowChromaMass] += delta;
            }

            if (chromaDelta <= 4) {
                features[ContextFeature.NeutralMass] += delta;
            }

            features[ContextFeature.GradientMagnitude] += sqrt(gradientX2 + gradientY2);
            features[ContextFeature.Energy] += delta * delta;
            features[ContextFeature.WeightedLaplacianError] +=
                (laplacianDelta * perpendicularError) / (12 + laplacianSum);

            updatePeak(features, ContextFeature.PeakDelta, delta);
            updatePeak(features, ContextFeature.PeakPerpendicularError, perpendicularError);
            updatePeak(features, ContextFeature.PeakQuarterResidual, quarterResidual);
            updatePeak(features, ContextFeature.PeakLaplacianDelta, laplacianDelta);
            updatePeak(features, ContextFeature.PeakDeltaOverGradient, delta / (10 + highGradient));
            updatePeak(features, ContextFeature.PeakResidualOverLowGradient, quarterResidual / (32 + lowGradient));
            updatePeak(features, ContextFeature.PeakResidualOverHighGradient, quarterResidual / (32 + highGradient));
            updatePeak(features, ContextFeature.PeakRelativeGradientDelta, gradientDelta / (48 + highGradient));
            updatePeak(features, ContextFeature.PeakRelativeLaplacianDelta, laplacianDelta / (24 + laplacianSum));
            updatePeak(features, ContextFeature.PeakRelativeLaplacianError, laplacianDelta / (24 + lowLaplacian));
            updatePeak(
                features,
                ContextFeature.PeakWeightedError,
                (perpendicularError * absoluteDelta) / (40 + highGradient),
            );
            updatePeak(features, ContextFeature.PeakAbsoluteDeltaRatio, absoluteDelta / (20 + lowGradient));
            updatePeak(features, ContextFeature.PeakExcessOverGradient, max(0, absoluteDelta - highGradient * 0.5));
            updatePeak(features, ContextFeature.PeakLaplacianGap, abs(refLaplacian - actLaplacian));
            updatePeak(features, ContextFeature.PeakInkOverChroma, ink / (5 + lowChroma));
            updatePeak(features, ContextFeature.PeakChromaGap, highChroma - lowChroma);
            updatePeak(features, ContextFeature.PeakInkOverChromaDelta, ink / (5 + chromaDelta));
            updatePeak(
                features,
                ContextFeature.PeakWeightedLaplacianError,
                (laplacianDelta * perpendicularError) / (24 + laplacianSum),
            );
        }
    }

    if (!count || features[ContextFeature.PeakDelta] < MIN_CONTEXT_PEAK || mass < MIN_CONTEXT_MASS) {
        // Keep the raw sums and peaks, leaving the fit and normalized columns at zero.
        return;
    }

    // Scale damping with the number of pixels to stabilize the shift estimate on flat patches.
    const regularization = DAMPING_PER_PIXEL * count,
        determinant = (xx + regularization) * (yy + regularization) - xy * xy,
        dx = ((yy + regularization) * projectionX - xy * projectionY) / determinant,
        dy = ((xx + regularization) * projectionY - xy * projectionX) / determinant;

    const fit = (projectionX * dx + projectionY * dy) / energy,
        axisFit =
            max(
                (projectionX * projectionX) / (xx + regularization),
                (projectionY * projectionY) / (yy + regularization),
            ) / energy;

    const maxShift = max(abs(dx), abs(dy)),
        minShift = min(abs(dx), abs(dy)),
        bias = max(abs(redSum), abs(greenSum), abs(blueSum));

    features.set(
        [
            count,
            mass,
            mass / count,
            bias,
            bias / mass,
            maxShift,
            minShift,
            fit,
            axisFit,
            fit - axisFit,
            mass * (1 - fit),
            mass * (1 - axisFit),
            features[ContextFeature.PeakDelta] * (1 - fit),
            bias * (1 - fit),
        ],
        ContextFeature.ChangedPixels,
    );

    for (let i = 0; i < CONTEXT_SUM_COUNT; i++) {
        features[ContextFeature.Normalized + i] = features[i] / mass;
    }
}
