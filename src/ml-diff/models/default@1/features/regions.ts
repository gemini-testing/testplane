import { RGBA_CHANNELS as PIXEL_BYTES } from "../../../../constants/png";
import { margin } from "../../../tree-format";
import { channelNovelty, dominantChannel } from "./channels";
import type { Forest } from "../../../tree-format";
import type { Screenshot } from "../../../types";

const { min, max, abs, sqrt, floor } = Math;

// Weak deltas contribute to the surrounding texture. Only stronger ones nominate centers.
const MIN_MAP_DELTA = 5;
const MIN_CENTER_DELTA = 12;
const CELL_SIZE = 8;
const MAX_PEAKS_PER_MAP = 15;
const MAX_PEAKS_PER_AXIS = 4;
const DUPLICATE_RADIUS = 3;
const AXIS_DELTA_WEIGHT = 0.25;
const MISSING_REGION_SCORE = -80;

// Map order matters when two proposals fall within the duplicate radius.
const enum PeakMap {
    OutsideRange,
    Residual,
    MatchedLoss,
    BlurredDelta,
}

const MAP_COUNT = PeakMap.BlurredDelta + 1;

interface Candidate {
    i: number;
    x: number;
    y: number;
    priority: number;
}

interface RegionMaps {
    delta: Uint8Array;
    outsideRange: Uint8Array;
    matchedLoss: Uint8Array;
    blurredDelta: Uint8Array;
    rows: Float64Array;
    cols: Float64Array;
    energy: number;
    peak: number;
    total: number;
}

// Each cell nominates a center for each type of evidence.
// Train and score the same sparse set, including cells touching the image edges.
function buildMaps(a: Screenshot, b: Screenshot): (RegionMaps & { pool: Candidate[] }) | undefined {
    const A = a.data,
        B = b.data,
        w = a.width,
        h = a.height,
        n = w * h,
        stride = w * PIXEL_BYTES;

    const columns = Math.ceil(w / CELL_SIZE),
        cellRows = Math.ceil(h / CELL_SIZE),
        cellCount = columns * cellRows;
    const peaks = new Float32Array(MAP_COUNT * cellCount),
        indices = new Uint32Array(peaks.length);
    const delta = new Uint8Array(n),
        outsideRange = new Uint8Array(n),
        matchedLoss = new Uint8Array(n),
        blurredDelta = new Uint8Array(n);
    const rows = new Float64Array(h),
        cols = new Float64Array(w),
        rowPeaks = new Uint32Array(h),
        columnPeaks = new Uint32Array(w);
    let energy = 0,
        peak = 0,
        total = 0;

    function propose(cell: number, map: PeakMap, q: number, i: number): void {
        const k = cell + map * cellCount;

        if (q > peaks[k]) {
            indices[k] = i;
            peaks[k] = q;
        }
    }

    for (let y = 0; y < h; y++) {
        const up = y ? stride : 0,
            down = y + 1 < h ? stride : 0;

        for (let x = 0, i = y * w; x < w; x++, i++) {
            const k = i * PIXEL_BYTES,
                dr = abs(A[k] - B[k]),
                dg = abs(A[k + 1] - B[k + 1]),
                db = abs(A[k + 2] - B[k + 2]),
                d = max(dr, dg, db);

            if (d < MIN_MAP_DELTA) {
                continue;
            }

            delta[i] = d;
            energy += d * d;
            total += d;
            peak = max(peak, d);

            if (d < MIN_CENTER_DELTA) {
                continue;
            }

            const j = k + dominantChannel(dr, dg, d, "red"),
                l = x ? PIXEL_BYTES : 0,
                r = x + 1 < w ? PIXEL_BYTES : 0;
            let hi = 0,
                lo = 255,
                hi2 = 0,
                lo2 = 255,
                smooth = 0,
                matched = d;
            const u = A[j],
                v = B[j];

            for (let dy = -1; dy <= 1; dy++) {
                const t = j + (dy < 0 ? -up : dy > 0 ? down : 0);
                hi = max(hi, A[t - l], A[t], A[t + r]);
                lo = min(lo, A[t - l], A[t], A[t + r]);
                hi2 = max(hi2, B[t - l], B[t], B[t + r]);
                lo2 = min(lo2, B[t - l], B[t], B[t + r]);

                // A [1, 2, 1] blur on both axes gives a total weight of 16.
                smooth += (A[t - l] - B[t - l] + (A[t + r] - B[t + r]) + 2 * (A[t] - B[t])) * (dy ? 1 : 2);

                // Compare both directions of the same shift.
                const z = j - (t - j);

                if (z >= PIXEL_BYTES && z < stride * h - PIXEL_BYTES) {
                    matched = min(
                        matched,
                        (abs(u - B[t - l]) + abs(v - A[z + l])) * 0.5,
                        (abs(u - B[t + r]) + abs(v - A[z - r])) * 0.5,
                        (abs(u - B[t]) + abs(v - A[z])) * 0.5,
                    );
                }
            }

            const range = max(hi, hi2) - min(lo, lo2),
                e = channelNovelty(u, v, lo, hi, lo2, hi2),
                blur = abs(smooth) / 16;
            const gx = A[j + r] + B[j + r] - A[j - l] - B[j - l],
                gy = A[j + down] + B[j + down] - A[j - up] - B[j - up];
            const residual = max(0, d - 0.45 * max(abs(gx), abs(gy)));

            outsideRange[i] = e;
            matchedLoss[i] = matched;
            blurredDelta[i] = blur;

            const c = floor(y / CELL_SIZE) * columns + floor(x / CELL_SIZE);

            // These training-time ranking weights determine which regions reach the forest.
            propose(c, PeakMap.OutsideRange, e + 0.18 * d + 0.3 * blur, i);
            propose(c, PeakMap.Residual, (residual + 0.18 * d + 0.15 * blur) / (range + 20), i);
            propose(c, PeakMap.MatchedLoss, (matched + 0.7 * e + blur) / (range + 25), i);
            propose(c, PeakMap.BlurredDelta, (blur + 0.08 * e + 0.03 * d) / sqrt(40 + range), i);

            const z = e + matched + AXIS_DELTA_WEIGHT * d;
            const rowPeak = rowPeaks[y],
                colPeak = columnPeaks[x];

            rows[y] += z;
            cols[x] += z;

            if (z > outsideRange[rowPeak] + matchedLoss[rowPeak] + AXIS_DELTA_WEIGHT * delta[rowPeak]) {
                rowPeaks[y] = i;
            }

            if (z > outsideRange[colPeak] + matchedLoss[colPeak] + AXIS_DELTA_WEIGHT * delta[colPeak]) {
                columnPeaks[x] = i;
            }
        }
    }

    if (peak < MIN_CENTER_DELTA) {
        return;
    }

    const maps = { delta, outsideRange, matchedLoss, blurredDelta, rows, cols, energy, peak, total };
    const pool = selectCenters(w, h, maps, peaks, indices, rowPeaks, columnPeaks);

    return { ...maps, pool };
}

function selectCenters(
    w: number,
    h: number,
    maps: RegionMaps,
    peaks: Float32Array,
    indices: Uint32Array,
    rowPeaks: Uint32Array,
    columnPeaks: Uint32Array,
): Candidate[] {
    const { delta, outsideRange, matchedLoss, blurredDelta, rows, cols } = maps;
    const cellCount = peaks.length / MAP_COUNT;
    const pool: Candidate[] = [];

    function select(i: number, priority: number): void {
        const x = i % w,
            y = floor(i / w);

        if (
            delta[i] < MIN_CENTER_DELTA ||
            pool.some(p => abs(p.x - x) <= DUPLICATE_RADIUS && abs(p.y - y) <= DUPLICATE_RADIUS)
        ) {
            return;
        }

        pool.push({ i, x, y, priority });
    }

    // Rank each map separately, then suppress nearby centers across all maps.
    for (let m = 0; m < MAP_COUNT; m++) {
        const best: { i: number; q: number }[] = [];
        const support = m === PeakMap.Residual ? matchedLoss : m === PeakMap.BlurredDelta ? blurredDelta : outsideRange;

        for (let t = m * cellCount; t < (m + 1) * cellCount; t++) {
            if (!peaks[t]) {
                continue;
            }

            const i = indices[t],
                x = i % w,
                y = floor(i / w);
            let mass = 0;

            for (let z = max(y - 1, 0); z <= min(y + 1, h - 1); z++) {
                for (let j = z * w + max(x - 1, 0); j <= z * w + min(x + 1, w - 1); j++) {
                    mass += support[j];
                }
            }

            const q = peaks[t] * (1 + (0.17 * mass) / (45 + delta[i]));

            if (best.length >= MAX_PEAKS_PER_MAP && best[MAX_PEAKS_PER_MAP - 1].q >= q) {
                continue;
            }

            let z = best.length;

            while (z > 0 && best[z - 1].q < q) {
                z--;
            }

            best.splice(z, 0, { i, q });

            if (best.length > MAX_PEAKS_PER_MAP) {
                best.pop();
            }
        }

        for (const p of best) {
            select(p.i, p.q / best[0].q);
        }
    }

    // Also inspect the strongest rows and columns for thin lines.
    for (const [mass, at] of [
        [rows, rowPeaks],
        [cols, columnPeaks],
    ]) {
        const top: number[] = [];

        for (let i = 0; i < mass.length; i++) {
            if (!mass[i] || (top.length >= MAX_PEAKS_PER_AXIS && mass[top[MAX_PEAKS_PER_AXIS - 1]] >= mass[i])) {
                continue;
            }

            let j = top.length;

            while (j && mass[top[j - 1]] < mass[i]) {
                j--;
            }

            top.splice(j, 0, i);

            if (top.length > MAX_PEAKS_PER_AXIS) {
                top.pop();
            }
        }

        for (const t of top) {
            select(at[t], mass[t] / mass[top[0]]);
        }
    }

    return pool;
}

const MAX_RUN_DISTANCE = 256;
const MAX_RUN_GAP = 4;
const SHIFT_REGULARIZATION = 50;

// Training adds four shift features per radius, except at the largest scale.
const NEIGHBORHOOD_RADII = [1, 3, 7, 13];
const MAX_SHIFT_RADIUS = 7;

function describeRegion(reference: Screenshot, actual: Screenshot, maps: RegionMaps, center: Candidate): Float32Array {
    const { width: w, height: h, data: A } = reference;
    const B = actual.data;
    const stride = w * PIXEL_BYTES;
    const { delta, outsideRange, matchedLoss, blurredDelta, rows, cols, peak, total, energy } = maps;
    const { i, x, y, priority } = center;
    const k = i * PIXEL_BYTES,
        d = delta[i],
        c = dominantChannel(A[k] - B[k], A[k + 1] - B[k + 1], d, "red");

    // The 205 columns are ordered as 7 center, 14 run, 180 neighborhood and 4 global features.
    const vec = [
        d,
        outsideRange[i],
        matchedLoss[i],
        blurredDelta[i],
        outsideRange[i] / d,
        matchedLoss[i] / d,
        blurredDelta[i] / d,
    ];

    // Keep changes of the same sign and at least a quarter of the center delta.
    const minRunDelta = max(16, 0.25 * d);

    for (const [along, cross, low, high, first, last] of [
        [1, w, x, w - x - 1, y, h - y - 1],
        [w, 1, y, h - y - 1, x, w - x - 1],
    ]) {
        let len = 0,
            mass = 0,
            constant = 0,
            weak = 0,
            close = 0,
            unexplained = 0,
            inside = 0;
        const base = A[k + c] - B[k + c];

        for (const dir of [-1, 1]) {
            let gap = 0;

            for (let t = dir === 1 ? 0 : 1; t <= min(MAX_RUN_DISTANCE, dir === 1 ? high : low); t++) {
                const j = i + t * dir * along,
                    p = j * PIXEL_BYTES + c;
                const change = A[p] - B[p];

                if (change * base <= 0 || abs(change) < minRunDelta) {
                    if (++gap > MAX_RUN_GAP) {
                        break;
                    }
                    continue;
                }

                gap = 0;
                len++;
                mass += abs(change);
                constant += +(abs(A[p] - A[k + c]) < 5 || abs(B[p] - B[k + c]) < 5);
                unexplained += outsideRange[j];
                weak += +(abs(change) < 48);

                const m = first ? j - cross : j + cross,
                    n = last ? j + cross : j - cross;

                if (first || last) {
                    close += +(delta[m] < 16 && delta[n] < 16);
                    inside += +(
                        min(
                            max(abs(A[p] - A[m * PIXEL_BYTES + c]), abs(A[p] - A[n * PIXEL_BYTES + c])),
                            max(abs(B[p] - B[m * PIXEL_BYTES + c]), abs(B[p] - B[n * PIXEL_BYTES + c])),
                        ) < 15
                    );
                }
            }
        }

        const length = max(len, 1);

        vec.push(
            len,
            mass,
            constant / length,
            close / length,
            inside / length,
            weak / length,
            unexplained / (1 + mass),
        );
    }

    // Capture texture, contrast and motion in progressively larger neighborhoods.
    let previousEnergy = 0;

    for (const r of NEIGHBORHOOD_RADII) {
        const measureShifts = r <= MAX_SHIFT_RADIUS;

        let n = 0,
            s = 0,
            absoluteSum = 0,
            squaredSum = 0,
            sa = 0,
            sb = 0,
            aa = 0,
            bb = 0,
            ab = 0,
            edgeA = 0,
            edgeB = 0,
            clean = 0,
            solid = 0,
            outsideSum = 0,
            blur = 0,
            outsideSquares = 0,
            outsideCount = 0,
            matchedSum = 0,
            stableEdges = 0,
            excess = 0,
            rough = 0,
            high = 0,
            row = 0,
            xy = 0,
            xx = SHIFT_REGULARIZATION,
            yy = SHIFT_REGULARIZATION,
            dx = 0,
            dy = 0,
            laplacian = 0,
            shade = 0,
            bright = 0,
            lo = 255,
            hi = 0,
            mi = 255,
            mx = 0;
        const shifts = new Float64Array(9);

        for (let z = max(0, y - r); z <= min(h - 1, y + r); z++) {
            let rowSum = 0;

            for (let a = max(0, x - r), j = z * w + a; a <= min(w - 1, x + r); a++, j++) {
                const p = j * PIXEL_BYTES + c,
                    u = A[p],
                    v = B[p],
                    t = u - v,
                    m = abs(t);
                const left = a ? p - PIXEL_BYTES : p,
                    right = a + 1 < w ? p + PIXEL_BYTES : p,
                    up = z ? p - stride : p,
                    down = z + 1 < h ? p + stride : p;
                const gx = (A[right] + B[right] - A[left] - B[left]) * 0.25,
                    gy = (A[down] + B[down] - A[up] - B[up]) * 0.25;

                xx += gx * gx;
                yy += gy * gy;
                xy += gx * gy;
                dx += gx * t;
                dy += gy * t;

                const ga = max(abs(A[left] - u), abs(A[right] - u), abs(A[up] - u), abs(A[down] - u));
                const gb = max(abs(B[left] - v), abs(B[right] - v), abs(B[up] - v), abs(B[down] - v));

                edgeA += ga;
                edgeB += gb;
                rough += abs(ga - gb);
                clean += +(ga < 5 && gb < 5 && m < 5);
                stableEdges += +(m < 5 && max(ga, gb) > 24);
                shade += +(t > 14);
                bright += +(t < -14);
                solid += +(delta[j] > 32);
                n++;
                s += t;
                absoluteSum += m;
                squaredSum += t * t;
                sa += u;
                sb += v;
                aa += u * u;
                bb += v * v;
                ab += u * v;
                lo = min(lo, u);
                hi = max(hi, u);
                mi = min(mi, v);
                mx = max(mx, v);
                outsideSum += outsideRange[j];
                outsideSquares += outsideRange[j] ** 2;
                outsideCount += +(outsideRange[j] >= 20);
                matchedSum += matchedLoss[j];
                blur += blurredDelta[j];
                high = max(high, m);
                rowSum += t;
                laplacian += abs(
                    4 * t - (A[left] + A[right] + A[up] + A[down]) + (B[left] + B[right] + B[up] + B[down]),
                );
                excess += max(0, m - 0.5 * (ga + gb));

                if (measureShifts && a && z && a + 1 < w && z + 1 < h) {
                    for (let f = 0, q = p - stride; q <= p + stride; q += stride) {
                        for (let l = q - PIXEL_BYTES; l <= q + PIXEL_BYTES; l += PIXEL_BYTES) {
                            const e = u - B[l];

                            shifts[f++] += e * e;
                        }
                    }
                }
            }

            row = max(row, abs(rowSum));
        }

        // Least-squares displacement and the remaining unexplained error.
        const det = xx * yy - xy * xy,
            shiftX = (dx * yy - dy * xy) / det,
            shiftY = (dy * xx - dx * xy) / det,
            err = max(0, squaredSum - dx * shiftX - dy * shiftY);
        const c1 = hi - lo,
            c2 = mx - mi,
            contrast = max(8, c1, c2),
            varianceA = max(0, aa - (sa * sa) / n),
            varianceB = max(0, bb - (sb * sb) / n),
            covariance = ab - (sa * sb) / n;

        vec.push(
            contrast,
            min(c1, c2) / contrast,
            abs(c1 - c2),
            abs(mx - hi) / contrast,
            abs(mi - lo) / contrast,
            high / contrast,
            d / contrast,
            absoluteSum / contrast,
            squaredSum / (contrast * contrast),
            abs(s) / (1 + absoluteSum),
            abs(s) / contrast,
            row / contrast,
            row / (1 + absoluteSum),
            sqrt(squaredSum) / (1 + absoluteSum),
            solid / n,
            clean / n,
            stableEdges / n,
            abs(shade - bright) / (1 + shade + bright),
            abs(edgeA - edgeB) / (edgeA + edgeB + 1),
            rough / (edgeA + edgeB + 1),
            absoluteSum / (edgeA + edgeB + 1),
            laplacian / (1 + absoluteSum),
            laplacian / (1 + edgeA + edgeB),
            excess / (1 + absoluteSum),
            outsideSum / (1 + absoluteSum),
            outsideSquares / (1 + squaredSum),
            outsideCount / n,
            matchedSum / (1 + absoluteSum),
            blur / (1 + absoluteSum),
            outsideSum / contrast,
            matchedSum / contrast,
            blur / contrast,
            abs(shiftX),
            abs(shiftY),
            err / (1 + squaredSum),
            err / (contrast * contrast),
            err / (xx + yy),
            abs(xy) / sqrt(xx * yy),
            covariance / (1 + sqrt(varianceA * varianceB)),
            (varianceA + varianceB - 2 * covariance) / (1 + varianceA + varianceB),
            abs(varianceA - varianceB) / (1 + varianceA + varianceB),
            previousEnergy / (1 + squaredSum),
        );

        if (measureShifts) {
            // Row-major 3×3 errors. Left/right are 3 and 5, up/down are 1 and 7.
            vec.push(
                min(...shifts) / (squaredSum + 1),
                min(...shifts) / (contrast * contrast + 1),
                min(shifts[3], shifts[5]) / (squaredSum + 1),
                min(shifts[1], shifts[7]) / (squaredSum + 1),
            );
        }

        previousEnergy = squaredSum;
    }

    vec.push(priority, d / peak, previousEnergy / (energy + 1), max(rows[y], cols[x]) / (1 + total));

    return Float32Array.from(vec);
}

export function regionPeak(forest: Forest, reference: Screenshot, actual: Screenshot): number {
    const maps = buildMaps(reference, actual);

    // Missing candidate scores have this finite floor in the training data.
    let best = MISSING_REGION_SCORE;

    if (maps) {
        for (const center of maps.pool) {
            best = max(best, margin(forest, describeRegion(reference, actual, maps, center)));
        }
    }

    return best;
}
