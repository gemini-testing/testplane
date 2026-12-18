import { BaseStateError } from "./base-state-error";

import type { ComparisonMeta, ImageInfo, RefImageInfo } from "../../../../types";
import type { CoordBounds, LooksSameOptions, LooksSameResult } from "looks-same";

interface DiffOptions extends LooksSameOptions {
    /** Path to the current screenshot */
    current: string;
    reference: string;
    diffColor: string;
}

type DiffAreas = Pick<LooksSameResult, "diffClusters" | "diffBounds"> & { diffRects?: CoordBounds[] };

interface ImageDiffErrorOptions {
    stateName: string;
    currImg: ImageInfo;
    refImg: RefImageInfo;
    diffOpts: DiffOptions;
    diffAreas?: DiffAreas;
    meta?: ComparisonMeta;
    diffBuffer: Buffer;
    differentPixels: number;
    diffRatio: number;
}

type ImageDiffErrorConstructor<T> = new (params: ImageDiffErrorOptions) => T;
type ImageDiffErrorData = Omit<ImageDiffErrorOptions, "diffAreas"> & DiffAreas;

/**
 * @category Errors
 */
export class ImageDiffError extends BaseStateError {
    message: string;
    diffOpts: DiffOptions;
    diffBounds?: DiffAreas["diffBounds"];
    diffClusters?: DiffAreas["diffClusters"];
    declare diffRects?: CoordBounds[];
    declare meta?: ComparisonMeta;
    diffBuffer: Buffer;
    differentPixels: number;
    diffRatio: number;

    static create<T extends ImageDiffError>(this: ImageDiffErrorConstructor<T>, options: ImageDiffErrorOptions): T {
        return new this(options);
    }

    static fromObject<T>(this: ImageDiffErrorConstructor<T>, data: ImageDiffErrorData): T {
        const { diffBounds, diffClusters, diffRects, ...rest } = data;

        return new this({ ...rest, diffAreas: { diffBounds, diffClusters, diffRects } });
    }

    constructor({
        stateName,
        currImg,
        refImg,
        diffOpts,
        diffAreas,
        meta,
        diffBuffer,
        differentPixels,
        diffRatio,
    }: ImageDiffErrorOptions) {
        super(stateName, currImg, refImg);

        this.message = `images are different for "${stateName}" state`;
        this.diffOpts = diffOpts;
        this.diffBounds = diffAreas?.diffBounds;
        this.diffClusters = diffAreas?.diffClusters;

        if (diffAreas?.diffRects) {
            this.diffRects = diffAreas.diffRects;
        }

        if (meta) {
            this.meta = meta;
        }

        this.diffBuffer = diffBuffer;
        this.differentPixels = differentPixels;
        this.diffRatio = diffRatio;
    }

    saveDiffTo(diffPath: string): Promise<null> {
        return import("../../../../image").then(m => m.Image.buildDiff({ diff: diffPath, ...this.diffOpts }));
    }
}
