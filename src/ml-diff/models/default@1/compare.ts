import { margin } from "../../tree-format";
import { extractFeatures, thresholdFor } from "./features";
import { hasCornerChange } from "./guards/corners";
import { missingShapes } from "./guards/disappearance";
import { missingLine } from "./guards/line";
import { hasTranslatedStroke } from "./guards/stroke";
import { createReportTiles } from "./report-tiles";

import type { ComparisonResult, Screenshot } from "../../types";
import type { Model } from "./weights";

export function compare(model: Model, reference: Screenshot, actual: Screenshot): ComparisonResult {
    if (reference.width !== actual.width || reference.height !== actual.height) {
        return { equal: false, reason: "dimensions", score: null };
    }

    if (reference.data.equals(actual.data)) {
        return { equal: true, reason: "identical", score: null };
    }

    const tiles = createReportTiles(reference, actual);
    const difference = (reason: string, score: number | null = null): ComparisonResult => ({
        equal: false,
        reason,
        score,
        diffRects: tiles.toRects(),
    });

    if (hasCornerChange(reference, actual)) {
        return difference("corners");
    }

    if (hasTranslatedStroke(reference, actual)) {
        return difference("translated-stroke");
    }

    const shapes = missingShapes(reference, actual);

    if (shapes.length) {
        shapes.forEach(tiles.markArea);

        return difference("missing-shape");
    }

    const line = missingLine(reference, actual);

    if (line) {
        tiles.markArea(line);

        return difference("missing-line");
    }

    const features = extractFeatures(model, reference, actual, tiles.mark);
    const score = margin(model.pair, features);

    if (score < thresholdFor(features)) {
        return { equal: true, reason: "rendering-noise", score };
    }

    return difference("structure", score);
}
