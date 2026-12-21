import fs from "fs";
import looksSame from "looks-same";
import { loadEsm } from "./utils/preload-utils";
import { DiffOptions, ImageSize } from "./types";
import { convertRgbaToPng } from "./utils/eight-bit-rgba-to-png";
import {
    BITS_IN_BYTE,
    PNG_HEIGHT_OFFSET,
    PNG_MIN_ASSIST_BYTES,
    PNG_SIGNATURE,
    PNG_WIDTH_OFFSET,
    RGBA_CHANNELS,
} from "./constants/png";

interface PngImageData {
    data: Buffer;
    size: ImageSize;
}

export interface Point {
    top: number;
    left: number;
}

export interface Size {
    width: number;
    height: number;
}

export type Rect = Point & Size;

export interface RGB {
    R: number;
    G: number;
    B: number;
}

export interface RGBA {
    r: number;
    g: number;
    b: number;
    a: number;
}

type CompareInput = string | Buffer | looksSame.BoundedImage;

export interface CompareOptions {
    canHaveCaret?: boolean;
    pixelRatio?: number;
    compareOpts?: looksSame.LooksSameOptions;
    tolerance?: number;
    antialiasingTolerance?: number;
}

type JsquashPngModule = typeof import("@jsquash/png/decode.js");

let initJsquashPromise: Promise<JsquashPngModule> | null = null;

export const initImage = (): Promise<JsquashPngModule> => {
    if (!initJsquashPromise) {
        const wasmLocation = require.resolve("@jsquash/png/codec/pkg/squoosh_png_bg.wasm");

        initJsquashPromise = Promise.all([
            loadEsm<JsquashPngModule>("@jsquash/png/decode.js"),
            fs.promises.readFile(wasmLocation),
        ]).then(async ([mod, wasmBytes]) => {
            await mod.init(wasmBytes);

            return mod;
        });
    }

    return initJsquashPromise;
};

const jsquashDecode = (buffer: ArrayBuffer): Promise<ImageData> => {
    return initImage().then(mod => mod.decode(buffer, { bitDepth: BITS_IN_BYTE }));
};

export const extractBase64PngSize = (base64EncodedPng: string): ImageSize => {
    // Strips data URI prefix if it exists
    const base64Data = base64EncodedPng.includes(";base64,")
        ? (base64EncodedPng.split(";base64,").pop() as string)
        : base64EncodedPng;

    if (base64Data.length <= PNG_MIN_ASSIST_BYTES) {
        throw new Error("Invalid base64 encoded png: too short");
    }

    const headerBytesToRead = Math.max(PNG_WIDTH_OFFSET, PNG_HEIGHT_OFFSET) + 4;
    const headerCharsToRead = Math.ceil(headerBytesToRead / 3) * 4;
    const pngHeader = Buffer.from(base64Data.slice(0, headerCharsToRead), "base64");

    if (!pngHeader.subarray(0, PNG_SIGNATURE.byteLength).equals(PNG_SIGNATURE)) {
        throw new Error("Invalid base64 encoded png: signature missmatch");
    }

    return {
        width: pngHeader.readUInt32BE(PNG_WIDTH_OFFSET),
        height: pngHeader.readUInt32BE(PNG_HEIGHT_OFFSET),
    };
};

const hasICCPChunk = (buffer: Buffer): boolean => {
    const auxChunkSizeBytes = 12; // 4 bytes for length, 4 bytes for type, 4 bytes for crc
    const iCCPChunkType = Buffer.from("iCCP", "ascii").readUInt32BE(0);
    const IDATChunkType = Buffer.from("IDAT", "ascii").readUInt32BE(0);
    const PLTEChunkType = Buffer.from("PLTE", "ascii").readUInt32BE(0);

    for (let nextChunkPointer = PNG_SIGNATURE.byteLength; nextChunkPointer <= buffer.length - auxChunkSizeBytes;) {
        const chunkLength = buffer.readUInt32BE(nextChunkPointer);
        const chunkType = buffer.readUInt32BE(nextChunkPointer + 4);

        if (chunkType === iCCPChunkType) {
            return true;
        }

        // If the iCCP chunk appears, it must precede the first IDAT chunk, and it must also precede the PLTE chunk if present
        // https://libpng.org/pub/png/spec/1.2/PNG-Chunks.html#C.iCCP
        if (chunkType === IDATChunkType || chunkType === PLTEChunkType) {
            return false;
        }

        nextChunkPointer += chunkLength + auxChunkSizeBytes;
    }

    return false;
};

export class Image {
    private _imgDataPromise: Promise<Buffer | null>;
    private _imgData: Buffer | null = null;
    private _width: number;
    private _height: number;
    private _composeImages: this[] = [];
    private _clearAreas: Rect[] = [];
    private _decodeError: Error | null = null;
    private _hasICCPChunk: boolean = false;

    static create(buffer: Buffer): Image {
        return new this(buffer);
    }

    constructor(buffer: Buffer);
    constructor(size: Size);
    constructor(bufferOrSize: Buffer | Size) {
        if (Buffer.isBuffer(bufferOrSize)) {
            this._width = bufferOrSize.readUInt32BE(PNG_WIDTH_OFFSET);
            this._height = bufferOrSize.readUInt32BE(PNG_HEIGHT_OFFSET);
            this._hasICCPChunk = hasICCPChunk(bufferOrSize);
            this._imgDataPromise = jsquashDecode(bufferOrSize)
                .then(({ data }) => {
                    return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
                })
                .catch(error => {
                    this._decodeError = error;
                    return null;
                });
            return;
        }

        this._width = Math.max(0, Math.floor(bufferOrSize.width));
        this._height = Math.max(0, Math.floor(bufferOrSize.height));

        const blackRgbaPixel = Buffer.from([0, 0, 0, 255]);
        this._imgData = Buffer.alloc(this._width * this._height * RGBA_CHANNELS);
        this._imgData.fill(blackRgbaPixel);
        this._imgDataPromise = Promise.resolve(this._imgData);
    }

    public get hasICCPChunk(): boolean {
        return this._hasICCPChunk;
    }

    async _getImgData(): Promise<Buffer> {
        if (this._imgData) {
            return this._imgData;
        }

        this._imgData = await this._imgDataPromise;
        if (!this._imgData) {
            throw new Error("Failed to decode image", { cause: this._decodeError });
        }
        return this._imgData;
    }

    _ensureImagesHaveSameWidth(): void {
        for (const image of this._composeImages) {
            if (image._width !== this._width) {
                throw new Error(
                    [
                        `It looks like viewport width changed while performing long page screenshot (${this._width}px -> ${image._width}px)`,
                        "Please make sure page is fully loaded before making screenshot",
                    ].join("\n"),
                );
            }
        }
    }

    getSize(): ImageSize {
        this._ensureImagesHaveSameWidth();

        const height = this._composeImages.reduce((acc, img) => acc + img._height, this._height);

        return { height, width: this._width };
    }

    async clone(): Promise<Image> {
        const imgData = await this._getImgData();
        const image = new Image({ width: this._width, height: this._height });
        image._imgData = Buffer.from(imgData);
        image._imgDataPromise = Promise.resolve(image._imgData);
        image._clearAreas = this._clearAreas.slice();
        image._composeImages = this._composeImages.slice();

        return image;
    }

    async crop(rect: Rect): Promise<void> {
        const imgData = await this._getImgData();

        let bufferPointer = 0;
        let sourceOffset = (rect.top * this._width + rect.left) * RGBA_CHANNELS;

        const actualWidth = Math.min(rect.width, this._width - rect.left);
        const actualHeight = Math.min(rect.height, this._height - rect.top);

        const bytesToCopy = actualWidth * RGBA_CHANNELS;
        const bytesToIterate = this._width * RGBA_CHANNELS;

        for (let i = 0; i < actualHeight; i++) {
            imgData.copy(imgData, bufferPointer, sourceOffset, sourceOffset + bytesToCopy);

            bufferPointer += bytesToCopy;
            sourceOffset += bytesToIterate;
        }

        this._imgData = imgData.subarray(0, bufferPointer);
        this._width = actualWidth;
        this._height = actualHeight;
    }

    addJoin(attachedImages: this[]): void {
        this._composeImages = this._composeImages.concat(attachedImages);
    }

    async applyJoin(): Promise<void> {
        if (this._composeImages.length) {
            this._ensureImagesHaveSameWidth();

            const resultHeight = this._composeImages.reduce((acc, img) => acc + img._height, this._height);
            const imageBuffers = await Promise.all([this, ...this._composeImages].map(img => img._getImgData()));

            this._imgData = Buffer.concat(imageBuffers);
            this._height = resultHeight;
            this._composeImages = [];
        }

        for (const rect of this._clearAreas) {
            await this.clearArea(rect);
        }
        this._clearAreas = [];
    }

    async clearArea(rect: Rect): Promise<void> {
        const clippedRect = this._clipRect(rect);
        if (!clippedRect) {
            return;
        }

        const imgData = await this._getImgData();

        let sourceOffset = (clippedRect.top * this._width + clippedRect.left) * RGBA_CHANNELS;

        const bytesToCopyAmount = clippedRect.width * RGBA_CHANNELS;
        const bytesToIterate = this._width * RGBA_CHANNELS;
        const bytesToFill = Buffer.from([0, 0, 0, 255]); // black RGBA

        for (let i = 0; i < clippedRect.height; i++) {
            imgData.fill(bytesToFill, sourceOffset, sourceOffset + bytesToCopyAmount);

            sourceOffset += bytesToIterate;
        }
    }

    async addClear(rect: Rect): Promise<void> {
        this._clearAreas.push(rect);
    }

    private _clipRect(rect: Rect): Rect | null {
        const left = Math.max(0, Math.floor(rect.left));
        const top = Math.max(0, Math.floor(rect.top));
        const right = Math.min(this._width, Math.ceil(rect.left + rect.width));
        const bottom = Math.min(this._height, Math.ceil(rect.top + rect.height));

        if (right <= left || bottom <= top) {
            return null;
        }

        return {
            left,
            top,
            width: right - left,
            height: bottom - top,
        };
    }

    async getRGB(x: number, y: number): Promise<RGB> {
        const imgData = await this._getImgData();
        const idx = (this._width * y + x) * RGBA_CHANNELS;

        return {
            R: imgData[idx],
            G: imgData[idx + 1],
            B: imgData[idx + 2],
        };
    }

    async _getPngBuffer(): Promise<Buffer> {
        const imageData = await this._getImgData();

        try {
            return convertRgbaToPng(imageData, this._width, this._height);
        } catch (e) {
            const baseMessage =
                `Failed to convert image buffer to PNG.\n` +
                `Expected image size (formatted as height x width): ${this._height} x ${this._width}.\n` +
                `Actual data present in buffer (formatted as height x width): ${this._height} x ${
                    imageData.length / (this._height * RGBA_CHANNELS)
                } or ${imageData.length / (this._width * RGBA_CHANNELS)} x ${this._width}.\n` +
                `This means the data is malformed or image size doesn't match actual image dimensions.\n`;
            throw new Error(baseMessage, { cause: e });
        }
    }

    async save(file: string): Promise<void> {
        const data = await this._getPngBuffer();

        await fs.promises.writeFile(file, data);
    }

    static fromBase64(base64: string): Image {
        return new this(Buffer.from(base64, "base64"));
    }

    async toPngBuffer(opts: { resolveWithObject: true }): Promise<PngImageData>;
    async toPngBuffer(opts: { resolveWithObject?: false }): Promise<Buffer>;
    async toPngBuffer(
        opts: { resolveWithObject?: boolean } = { resolveWithObject: true },
    ): Promise<PngImageData | Buffer> {
        const data = await this._getPngBuffer();

        return opts.resolveWithObject ? { data, size: { width: this._width, height: this._height } } : data;
    }

    static compare(
        path1: CompareInput,
        path2: CompareInput,
        opts: CompareOptions = {},
    ): Promise<looksSame.LooksSameResult<true>> {
        const compareOptions: looksSame.LooksSameOptions = {
            ignoreCaret: opts.canHaveCaret,
            pixelRatio: opts.pixelRatio,
            ...opts.compareOpts,
        };
        if (opts.tolerance) {
            compareOptions.tolerance = opts.tolerance;
        }
        if (opts.antialiasingTolerance) {
            compareOptions.antialiasingTolerance = opts.antialiasingTolerance;
        }

        return looksSame(path1, path2, { ...compareOptions, createDiffImage: true });
    }

    static buildDiff(opts: DiffOptions): Promise<null> {
        const { diffColor: highlightColor, ...otherOpts } = opts;
        const diffOptions = { highlightColor, ...otherOpts };

        return looksSame.createDiff(diffOptions);
    }
}
