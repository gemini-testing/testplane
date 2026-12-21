import { detectColorChange } from "./color";
import { detectLocalChange } from "./local-change";
import { groupFeatures } from "./groups";
import { inkFeatures } from "./ink";
import { motionFeatures } from "./motion";
import { patchFeatures } from "./patch";
import { regionPeak } from "./regions";
import { residualFeatures } from "./residual";
import { addShiftFeatures } from "./shifts";
import { WINDOW_SCORE_OFFSET, windowFeatures } from "./window";

import type { Screenshot } from "../../../types";
import type { Model } from "../weights";
import type { MarkTile } from "./patch";

// The pair forest addresses a fixed 10-bit column index. These are absolute
// offsets in the training matrices, including blocks that intentionally overlap.
const PAIR_FEATURE_COUNT = 1024;
const OFFSET = {
    residual: 0,
    patch: 296,
    flags: 664,
    motion: 671,
    window: 711,
    group: 832,
    ink: 955,
    region: 971,
} as const;
const WINDOW_PEAK = OFFSET.window + WINDOW_SCORE_OFFSET;

export function extractFeatures(
    model: Model,
    reference: Screenshot,
    actual: Screenshot,
    markPositive?: MarkTile,
): Float32Array {
    const features = new Float32Array(PAIR_FEATURE_COUNT);

    features.set(residualFeatures(reference, actual), OFFSET.residual);
    features.set(patchFeatures(model, reference, actual, markPositive), OFFSET.patch);

    const color = detectColorChange(reference, actual);
    const change = detectLocalChange(reference, actual);

    features.set(
        [
            Number(color === "glyph"),
            Number(color === "saturation"),
            Number(color === "brightness"),
            Number(change === "isolated-stroke"),
            Number(change === "stroke"),
            Number(change === "local-color"),
            Number(change === "local-shift"),
        ],
        OFFSET.flags,
    );
    features.set(motionFeatures(reference, actual), OFFSET.motion);

    // Groups and ink replace parts of the window block, so write the window first.
    features.set(windowFeatures(model.window, reference, actual), OFFSET.window);
    features.set(inkFeatures(model.ink, reference, actual), OFFSET.ink);
    features.set(groupFeatures(model.component, reference, actual), OFFSET.group);

    // The continuation reuses some earlier columns, including the glyph,
    // brightness and local-color flags. The remaining flags still feed the forest.
    addShiftFeatures(features, reference, actual);
    features[OFFSET.region] = regionPeak(model.region, reference, actual);

    return features;
}

// Lower the cutoff only when both the ink and window detectors see a stroke.
const INK_STROKE_THRESHOLD = 4;
const WINDOW_STROKE_THRESHOLD = 1;
const INITIAL_THRESHOLD = 2.6;
const STROKE_THRESHOLD = 0;

// The packed forest scales the first-stage trees by PREFIX_SCALE in training/train.py.
// Apply the same scale to their centered cutoff before adding the final adjustment.
const PREFIX_SCALE = 0.18;
const PREFIX_CENTER = 2;
const CONTINUATION_THRESHOLD = -0.25;

export function thresholdFor(features: Float32Array): number {
    const stroke = features[OFFSET.ink] > INK_STROKE_THRESHOLD && features[WINDOW_PEAK] > WINDOW_STROKE_THRESHOLD;
    const initialThreshold = stroke ? STROKE_THRESHOLD : INITIAL_THRESHOLD;

    return PREFIX_SCALE * (initialThreshold - PREFIX_CENTER) + CONTINUATION_THRESHOLD;
}
