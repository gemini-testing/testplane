import { pngValidator } from "png-validator";
import {
    PNG_BIT_DEPTH_EIGHT_BIT,
    PNG_BIT_DEPTH_OFFSET,
    PNG_COLOR_TYPE_GRAYSCALE,
    PNG_COLOR_TYPE_INDEXED,
    PNG_COLOR_TYPE_OFFSET,
    PNG_COLOR_TYPE_RGB,
    PNG_COLOR_TYPE_RGBA,
    PNG_HEIGHT_OFFSET,
    PNG_INTERLACE_NO_INTERLACE,
    PNG_INTERLACE_OFFSET,
    PNG_WIDTH_OFFSET,
    RGBA_CHANNELS,
} from "../constants/png";
import { initImage } from "../image";

import type { Screenshot } from "./types";

// Limit each decoded RGBA buffer to 32 MiB before allocating it in the worker.
const MAX_PIXELS = (32 * 1024 * 1024) / RGBA_CHANNELS;
const INDEXED_BIT_DEPTHS = [1, 2, 4, 8];
const EIGHT_BIT_COLOR_TYPES = [PNG_COLOR_TYPE_GRAYSCALE, PNG_COLOR_TYPE_RGB, PNG_COLOR_TYPE_RGBA];

export async function decodeScreenshot(bytes: Uint8Array): Promise<Screenshot> {
    // The worker receives a structured clone of a Buffer as a Uint8Array.
    const png = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);

    pngValidator(png);

    const width = png.readUInt32BE(PNG_WIDTH_OFFSET);
    const height = png.readUInt32BE(PNG_HEIGHT_OFFSET);
    const depth = png[PNG_BIT_DEPTH_OFFSET];
    const colorType = png[PNG_COLOR_TYPE_OFFSET];
    const interlaced = png[PNG_INTERLACE_OFFSET] !== PNG_INTERLACE_NO_INTERLACE;
    const supported =
        colorType === PNG_COLOR_TYPE_INDEXED
            ? INDEXED_BIT_DEPTHS.includes(depth)
            : depth === PNG_BIT_DEPTH_EIGHT_BIT && EIGHT_BIT_COLOR_TYPES.includes(colorType);

    if (!width || !height || width * height > MAX_PIXELS || !supported || interlaced) {
        throw new Error("Unsupported ML screenshot dimensions or PNG format");
    }

    const { decode } = await initImage();
    const { data: rgba } = await decode(png);
    const data = Buffer.from(rgba.buffer, rgba.byteOffset, rgba.byteLength);

    for (let alpha = RGBA_CHANNELS - 1; alpha < data.length; alpha += RGBA_CHANNELS) {
        if (data[alpha] !== 255) {
            throw new Error("ML comparison requires opaque screenshots");
        }
    }

    return { width, height, data };
}
