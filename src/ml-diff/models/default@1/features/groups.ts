import { margin } from "../../../tree-format";
import { ComponentFeature, scanComponents } from "./components";
import { MISSING_SCORE, STRONG_SCORE } from "./constants";

import type { Forest } from "../../../tree-format";
import type { Screenshot } from "../../../types";

const MAX_COMPONENTS = 320;
const PEAK_FEATURES = [
    ComponentFeature.Peak,
    ComponentFeature.Size,
    ComponentFeature.ShortSide,
    ComponentFeature.LongSide,
    ComponentFeature.Density,
    ComponentFeature.MeanDelta,
    ComponentFeature.EnergyShare,
    ComponentFeature.InkShare,
    ComponentFeature.BiasShare,
    ComponentFeature.SurroundingCount,
    ComponentFeature.SurroundingPeak,
    ComponentFeature.RelativeSurroundingMass,
    ComponentFeature.FlatShare,
    ComponentFeature.MeanFixedNeighbors,
    ComponentFeature.Novelty,
    ComponentFeature.DeltaOverHighContrast,
];

const enum GroupSummary {
    Count = 0,
    Best = 1,
    Second = 2,
    PositiveCount = 3,
    StrongCount = 4,
    ScoreSum = 5,
    BestWeightedScore = 6,
    TotalSize = 7,
}

const PEAK_OFFSET = GroupSummary.TotalSize + 1;

export function groupFeatures(model: Forest, reference: Screenshot, actual: Screenshot): Float32Array {
    const output = new Float32Array(PEAK_OFFSET + PEAK_FEATURES.length);

    scanComponents(reference, actual, features => {
        const score = margin(model, features);

        if (!output[GroupSummary.Count] || score > output[GroupSummary.Best]) {
            output[GroupSummary.Second] = output[GroupSummary.Count] ? output[GroupSummary.Best] : MISSING_SCORE;
            output[GroupSummary.Best] = score;

            for (const [index, column] of PEAK_FEATURES.entries()) {
                output[PEAK_OFFSET + index] = features[column];
            }
        } else {
            output[GroupSummary.Second] = Math.max(output[GroupSummary.Second], score);
        }

        output[GroupSummary.Count]++;
        output[GroupSummary.PositiveCount] += Number(score > 0);
        output[GroupSummary.StrongCount] += Number(score > STRONG_SCORE);
        output[GroupSummary.ScoreSum] += score;
        output[GroupSummary.BestWeightedScore] = Math.max(
            output[GroupSummary.BestWeightedScore],
            score + Math.log1p(features[ComponentFeature.Size]),
        );
        output[GroupSummary.TotalSize] += features[ComponentFeature.Size];

        return output[GroupSummary.Count] >= MAX_COMPONENTS;
    });

    return output;
}
