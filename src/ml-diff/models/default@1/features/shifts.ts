import { RGBA_CHANNELS as PIXEL_BYTES } from "../../../../constants/png";
import { dominantChannel } from "./channels";
import type { Screenshot } from "../../../types";

const { abs, max, min } = Math;
const BLOCK_SIZE = 5;

// Pixel loss uses the largest absolute channel difference. Neighborhood loss
// also accounts for nearby pixels that should move with the center.
const MIN_PIXEL_DELTA = 9;
const NEIGHBOR_WEIGHT = 0.15;
const PERFECT_MATCH_LOSS = 3;
const NEAR_MATCH_LOSS_RATIO = 0.24;
const STRONG_RESIDUAL = 54;

// A block needs enough total contrast for its remaining loss to be meaningful.
const MIN_BLOCK_DELTA = 240;
const EXACT_BLOCK_LOSS = 6;
const HARD_BLOCK_LOSS_RATIO = 0.72;

// The first 925 trees never split on these columns. The continuation uses
// them for motion evidence without changing the 10-bit feature index format.
const enum ShiftColumn {
    UnresolvedShare = 26,
    VerticalLossShare = 82,
    BestLossShare = 138,
    BidirectionalLossShare = 194,
    PerfectShare = 250,
    NearShare = 297,
    DominantGain = 327,
    TwoRowGain = 342,
    HorizontalGain = 648,
    PeakLoss = 651,
    StrongPixels = 664,
    PeakLocalLoss = 666,
    WorstBlock = 669,
    SecondWorstBlock = 887,
    WorstLocalBlock = 939,
    RelativeBlockLoss = 941,
    RelativeLocalLoss = 972,
    ExactBlockShare = 973,
    HardBlockShare = 974,
}

export function addShiftFeatures(features: Float32Array, reference: Screenshot, actual: Screenshot): void {
    const { width: w, height: h, data: A } = reference;
    const B = actual.data;
    const stride = w * PIXEL_BYTES;
    const cols = Math.ceil(w / BLOCK_SIZE);
    const blocks = cols * Math.ceil(h / BLOCK_SIZE);
    const pixelLoss = new Float32Array(blocks);
    const neighborhoodLoss = new Float32Array(blocks);
    const rawDelta = new Float32Array(blocks);

    // Test both directions for one row, two rows and one column, in that order.
    const verticalShifts = [-stride, stride, -stride * 2, stride * 2];
    const shifts = [...verticalShifts, -PIXEL_BYTES, PIXEL_BYTES];
    const gains = new Float64Array(shifts.length);

    let total = 0,
        unresolved = 0,
        verticalLoss = 0,
        bestLoss = 0,
        bidirectionalLoss = 0,
        perfect = 0,
        near = 0;

    let peakLoss = 0,
        strongPixels = 0,
        worstBlock = 0,
        worstLocal = 0,
        largeBlocks = 0,
        maxLocal = 0,
        exactBlocks = 0;

    // Compare shifts in both directions and check the two perpendicular neighbors for consistent motion.
    for (let y = 0; y < h; y++) {
        for (let x = 0, i = y * w; x < w; x++, i++) {
            const t = i * PIXEL_BYTES;
            const r = abs(A[t] - B[t]),
                g = abs(A[t + 1] - B[t + 1]),
                b = abs(A[t + 2] - B[t + 2]);
            const d = max(r, g, b);

            if (d < MIN_PIXEL_DELTA) {
                continue;
            }

            const p = t + dominantChannel(r, g, d, "red");
            const refValue = A[p],
                actValue = B[p];
            let bestPixel = d,
                localLoss = d,
                bestBoth = d,
                vertical = d,
                shiftIndex = -1;

            // Leave room for one more neighbor beyond the largest shift on each axis.
            const canShiftY = y > 2 && y < h - 3;
            const canShiftX = x > 1 && x < w - 2;

            for (let k = 0; k < shifts.length; k++) {
                const isVertical = k < verticalShifts.length;
                const canShift = isVertical ? canShiftY : canShiftX;

                if (!canShift) {
                    continue;
                }

                const j = p + shifts[k],
                    l = p - shifts[k];
                const forward = abs(refValue - B[j]),
                    backward = abs(actValue - A[l]);
                const mean = (forward + backward) * 0.5;

                bestBoth = min(bestBoth, max(forward, backward));

                if (mean >= localLoss && mean >= bestPixel) {
                    continue;
                }

                bestPixel = min(bestPixel, mean);

                const neighbor = isVertical ? (canShiftX ? PIXEL_BYTES : stride) : canShiftY ? stride : PIXEL_BYTES;
                const before = abs(A[p - neighbor] - B[j - neighbor]) + abs(B[p - neighbor] - A[l - neighbor]);
                const after = abs(A[p + neighbor] - B[j + neighbor]) + abs(B[p + neighbor] - A[l + neighbor]);
                const loss = mean + (before + after) * NEIGHBOR_WEIGHT;

                if (loss < localLoss) {
                    localLoss = loss;
                    shiftIndex = k;
                }

                if (isVertical) {
                    vertical = min(vertical, loss);
                }
            }

            if (shiftIndex >= 0) {
                gains[shiftIndex] += d - localLoss;
            }

            total += d;
            unresolved += localLoss;
            verticalLoss += vertical;
            bestLoss += bestPixel;
            bidirectionalLoss += bestBoth;
            perfect += localLoss < PERFECT_MATCH_LOSS ? d : 0;
            near += localLoss < NEAR_MATCH_LOSS_RATIO * d ? d : 0;
            peakLoss = max(peakLoss, bestPixel);
            strongPixels += bestPixel > STRONG_RESIDUAL ? 1 : 0;
            maxLocal = max(maxLocal, localLoss);

            const block = Math.floor(y / BLOCK_SIZE) * cols + Math.floor(x / BLOCK_SIZE);

            rawDelta[block] += d;
            pixelLoss[block] += bestPixel;
            neighborhoodLoss[block] += localLoss;
        }
    }

    let largestBlock = 0,
        secondWorst = 0,
        hardBlocks = 0;

    // Aggregate the two strongest residuals across 5×5 blocks.
    for (let i = 0; i < blocks; i++) {
        if (!rawDelta[i]) {
            continue;
        }

        if (pixelLoss[i] > worstBlock) {
            secondWorst = worstBlock;
            worstBlock = pixelLoss[i];
        } else {
            secondWorst = max(secondWorst, pixelLoss[i]);
        }

        worstLocal = max(worstLocal, neighborhoodLoss[i]);
        largestBlock = max(largestBlock, rawDelta[i]);

        if (rawDelta[i] > MIN_BLOCK_DELTA) {
            largeBlocks++;
            exactBlocks += neighborhoodLoss[i] < EXACT_BLOCK_LOSS ? 1 : 0;
            hardBlocks += neighborhoodLoss[i] > rawDelta[i] * HARD_BLOCK_LOSS_RATIO ? 1 : 0;
        }
    }

    const normalizer = max(1, total);
    const [, , upTwo, downTwo, left, right] = gains;

    features[ShiftColumn.UnresolvedShare] = unresolved / normalizer;
    features[ShiftColumn.VerticalLossShare] = verticalLoss / normalizer;
    features[ShiftColumn.BestLossShare] = bestLoss / normalizer;
    features[ShiftColumn.BidirectionalLossShare] = bidirectionalLoss / normalizer;
    features[ShiftColumn.PerfectShare] = perfect / normalizer;
    features[ShiftColumn.NearShare] = near / normalizer;
    features[ShiftColumn.DominantGain] = max(...gains) / normalizer;
    features[ShiftColumn.TwoRowGain] = (upTwo + downTwo) / normalizer;
    features[ShiftColumn.HorizontalGain] = (left + right) / normalizer;
    features[ShiftColumn.PeakLoss] = peakLoss;
    features[ShiftColumn.StrongPixels] = strongPixels;
    features[ShiftColumn.PeakLocalLoss] = maxLocal;
    features[ShiftColumn.WorstBlock] = worstBlock;
    features[ShiftColumn.SecondWorstBlock] = secondWorst;
    features[ShiftColumn.WorstLocalBlock] = worstLocal;
    features[ShiftColumn.RelativeBlockLoss] = worstBlock / max(1, largestBlock);
    features[ShiftColumn.RelativeLocalLoss] = worstLocal / max(1, largestBlock);
    features[ShiftColumn.ExactBlockShare] = exactBlocks / max(1, largeBlocks);
    features[ShiftColumn.HardBlockShare] = hardBlocks / max(1, largeBlocks);
}
