import { margin } from "../../../tree-format";
import { MIN_CHANNEL_DELTA } from "./constants";
import { LOCAL_FEATURE_COUNT, LocalFeature, scanTiles } from "./local";

import type { Screenshot } from "../../../types";
import type { Model } from "../weights";

const MEAN_OFFSET = LOCAL_FEATURE_COUNT;
const BEST_TILE_OFFSET = MEAN_OFFSET + LOCAL_FEATURE_COUNT;
const SUMMARY_OFFSET = BEST_TILE_OFFSET + LOCAL_FEATURE_COUNT;
const SUMMARY_SIZE = 26;

// These score bins and weights define the patch columns in the training matrix.
const MISSING_PATCH_SCORE = -60;
const LOW_SCORE = -4;
const MEDIUM_SCORE = -2;
const LOCAL_SCORE_WEIGHT = 0.4;
const MASS_SCALE = 250;

export type MarkTile = (x: number, y: number) => void;

export function patchFeatures(
    { patch, local }: Model,
    reference: Screenshot,
    actual: Screenshot,
    markPositive?: MarkTile,
): Float32Array {
    // Maxima come first, followed by means, the best tile and score statistics.
    const output = new Float32Array(SUMMARY_OFFSET + SUMMARY_SIZE);

    let best = MISSING_PATCH_SCORE,
        second = MISSING_PATCH_SCORE,
        bestLocal = MISSING_PATCH_SCORE;
    let count = 0,
        positive = 0,
        low = 0,
        medium = 0;
    let mass = 0,
        peak = 0,
        sum = 0,
        sumSquares = 0;
    let combined = 0,
        weightedPeak = 0,
        confidence = 0,
        peakConfidence = 0,
        massConfidence = 0,
        weightedMass = 0;

    scanTiles(reference, actual, (tile, x, y) => {
        const tileMass = tile[LocalFeature.Mass],
            tilePeak = tile[LocalFeature.Peak];

        if (tilePeak < MIN_CHANNEL_DELTA) {
            return;
        }

        const score = margin(patch, tile);
        const localScore = margin(local, tile);

        if (localScore > 0) {
            markPositive?.(x, y);
        }

        if (score > best) {
            second = best;
            best = score;
            output.set(tile, BEST_TILE_OFFSET);
        } else if (score > second) {
            second = score;
        }

        for (let j = 0; j < LOCAL_FEATURE_COUNT; j++) {
            if (!count || tile[j] > output[j]) {
                output[j] = tile[j];
            }

            output[MEAN_OFFSET + j] += tile[j];
        }

        count++;
        mass += tileMass;
        peak = Math.max(peak, tilePeak);
        bestLocal = Math.max(localScore, bestLocal);
        positive += Number(score > 0);
        medium += Number(score > MEDIUM_SCORE);
        low += Number(score < LOW_SCORE);
        sum += score;
        sumSquares += score * score;

        const denominator = 1 + Math.exp(-score);

        combined = Math.max(combined, score + LOCAL_SCORE_WEIGHT * localScore);
        weightedPeak = Math.max(weightedPeak, score * tilePeak);
        confidence += 1 / denominator;
        peakConfidence = Math.max(peakConfidence, tilePeak / denominator);
        massConfidence = Math.max(massConfidence, tileMass / denominator);
        weightedMass = Math.max(weightedMass, score + Math.log(1 + tileMass / MASS_SCALE));
    });

    const divisor = count || 1;

    for (let j = 0; j < LOCAL_FEATURE_COUNT; j++) {
        output[MEAN_OFFSET + j] /= divisor;
    }

    output.set(
        [
            best,
            second,
            best - second,
            bestLocal,
            count,
            positive,
            positive / divisor,
            low,
            low / divisor,
            mass,
            mass / divisor,
            medium,
            medium / divisor,
            peak,
            sum / divisor,
            sumSquares / divisor,
            combined,
            weightedPeak,
            confidence,
            confidence / divisor,
            peakConfidence,
            massConfidence,
            weightedMass,
            best - sum / divisor,
            best - bestLocal,
            second - bestLocal,
        ],
        SUMMARY_OFFSET,
    );

    return output;
}
