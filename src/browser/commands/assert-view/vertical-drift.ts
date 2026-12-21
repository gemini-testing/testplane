import { constants as zlib } from "node:zlib";
import { PNG_HEIGHT_OFFSET, PNG_WIDTH_OFFSET, RGBA_CHANNELS } from "../../../constants/png";
import { Image } from "../../../image";
import { convertRgbaToPng } from "../../../utils/eight-bit-rgba-to-png";

import type { BoundedImage, CoordBounds, LooksSameResult } from "looks-same";
import type { CompareOptions } from "../../../image";
import type { ImageSize } from "../../../types";

// Bound the cost of deciding whether to run a second full comparison.
const MAX_SAMPLES_PER_AXIS = 64;
const MIN_PROBE_IMPROVEMENT_FACTOR = 2;

interface Alignment {
    referenceOffsetY: number;
    height: number;
    equal: boolean;
    differentPixels: number;
    totalPixels: number;
    getMlInputs(): [Buffer, Buffer];
}

// Reuse the probe's decoded RGBA pixels for the looks-same retry.
function region(source: Buffer, size: ImageSize, top: number, height: number): BoundedImage & { rgb: ImageSize } {
    return { source, rgb: size, boundingBox: { left: 0, top, right: size.width - 1, bottom: top + height - 1 } };
}

function pixels(data: Buffer): Uint32Array {
    return new Uint32Array(data.buffer, data.byteOffset, data.byteLength / RGBA_CHANNELS);
}

function bestCrop(
    tall: Uint32Array,
    short: Uint32Array,
    width: number,
    delta: number,
): { top: number; identical: boolean } {
    let best = Infinity;
    let winner = 0;

    // Count exact RGBA mismatches in each possible overlap. Keep the first offset on a tie.
    for (let top = 0; top <= delta; top++) {
        const start = top * width;
        let differences = 0;

        for (let i = 0; i < short.length && differences < best; i++) {
            if (tall[start + i] !== short[i]) {
                differences++;
            }
        }

        if (differences < best) {
            best = differences;
            winner = top;

            if (best === 0) {
                break;
            }
        }
    }

    return { top: winner, identical: best === 0 };
}

// Sample the diff and its surroundings. Stationary content nearby helps
// distinguish a moving element from a shift of the entire screenshot.
function probeAxis(first: number, last: number, limit: number): number[] {
    const margin = Math.ceil((last - first + 1) / 2);
    const start = Math.max(0, first - margin);
    const end = Math.min(limit - 1, last + margin);
    const count = Math.min(MAX_SAMPLES_PER_AXIS, end - start + 1);
    const step = (end - start) / Math.max(1, count - 1);

    return Array.from({ length: count }, (_, i) => start + Math.round(i * step));
}

function probeShift(ref: Uint32Array, curr: Uint32Array, size: ImageSize, bounds: CoordBounds): number {
    const { width, height } = size;
    const columns = probeAxis(bounds.left, bounds.right, width);
    const rows = probeAxis(bounds.top, bounds.bottom, height - 1);
    let original = 0;
    let trimReference = 0;
    let trimActual = 0;

    for (const y of rows) {
        for (const x of columns) {
            const i = y * width + x;

            // Average both unshifted rows so neither edge gets a free pass.
            original += (Number(ref[i] !== curr[i]) + Number(ref[i + width] !== curr[i + width])) / 2;
            trimReference += Number(ref[i + width] !== curr[i]);
            trimActual += Number(ref[i] !== curr[i + width]);
        }
    }

    // A tie gives no evidence about which edge to trim.
    const best = Math.min(trimReference, trimActual);

    if (trimReference === trimActual || best * MIN_PROBE_IMPROVEMENT_FACTOR > original) {
        return 0;
    }

    return trimReference < trimActual ? 1 : -1;
}

async function tryAlign(
    reference: Buffer,
    actual: Buffer,
    current: Image,
    original: LooksSameResult<true>,
    options: CompareOptions,
): Promise<Alignment | undefined> {
    const size = current.getSize();
    const { width, height } = size;
    const refHeight = reference.readUInt32BE(PNG_HEIGHT_OFFSET);
    const delta = Math.abs(height - refHeight);

    if (original.equal || reference.readUInt32BE(PNG_WIDTH_OFFSET) !== width) {
        return;
    }

    const { pixelRatio = 0 } = options;

    // Rounding a single CSS pixel can change the capture height by up to one DPR in device pixels.
    if (delta && (!Number.isFinite(pixelRatio) || delta > pixelRatio)) {
        return;
    }

    if (!delta && height < 2) {
        return;
    }

    const referenceSize = { width, height: refHeight };
    const [ref, curr] = await Promise.all([new Image(reference)._getImgData(), current._getImgData()]);
    const refPixels = pixels(ref);
    const currPixels = pixels(curr);

    let referenceOffsetY: number;
    let identical = false;

    if (delta) {
        const tallerRef = refHeight > height;
        const crop = tallerRef
            ? bestCrop(refPixels, currPixels, width, delta)
            : bestCrop(currPixels, refPixels, width, delta);
        referenceOffsetY = tallerRef ? crop.top : -crop.top;
        identical = crop.identical;
    } else {
        referenceOffsetY = probeShift(refPixels, currPixels, size, original.diffBounds);

        if (!referenceOffsetY) {
            return;
        }
    }

    const rows = delta ? Math.min(height, refHeight) : height - 1;
    const refTop = Math.max(referenceOffsetY, 0);
    const currTop = Math.max(-referenceOffsetY, 0);
    const { equal, differentPixels, totalPixels } = identical
        ? { equal: true, differentPixels: 0, totalPixels: width * rows }
        : await Image.compare(region(ref, referenceSize, refTop, rows), region(curr, size, currTop, rows), options);

    if (!delta && !equal && differentPixels >= original.differentPixels) {
        return;
    }

    const stride = width * RGBA_CHANNELS;
    const png = (data: Buffer, top: number): Buffer =>
        convertRgbaToPng(data.subarray(top * stride, (top + rows) * stride), width, rows, zlib.Z_BEST_SPEED);

    return {
        equal,
        differentPixels,
        totalPixels,
        referenceOffsetY,
        height: rows,
        // Encode only the inputs that were cropped and only if ML is reached.
        getMlInputs(): [Buffer, Buffer] {
            return [rows === refHeight ? reference : png(ref, refTop), rows === height ? actual : png(curr, currTop)];
        },
    };
}

// The model sees only the overlap. Restore the exact bounds on the uncropped actual image.
function reportRects(rects: CoordBounds[], referenceOffsetY: number): CoordBounds[] {
    if (referenceOffsetY >= 0) {
        return rects;
    }

    return rects.map(({ left, top, right, bottom }) => ({
        left,
        top: top - referenceOffsetY,
        right,
        bottom: bottom - referenceOffsetY,
    }));
}

export = { tryAlign, reportRects };
