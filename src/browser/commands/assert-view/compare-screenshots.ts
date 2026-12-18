import { Image } from "../../../image";
import mlDiff from "../../../ml-diff";
import verticalDrift from "./vertical-drift";

import type { CoordBounds, LooksSameResult } from "looks-same";
import type { AssertViewOpts } from "../../../config/types";
import type { CompareOptions } from "../../../image";
import type { ComparisonMeta, ImageSize } from "../../../types";

interface Options {
    compareOptions: CompareOptions;
    ignoreDiffPixelCount?: AssertViewOpts["ignoreDiffPixelCount"];
    updateRefs?: boolean;
    model?: string | false;
}

// looks-same returns the reference dimensions at runtime but omits them from its types.
type Original = LooksSameResult<true> & { metaInfo?: { refImg: { size: ImageSize } } };
type Mismatch = Extract<Original, { equal: false }>;

// Only an ML acceptance needs to keep the original diff alongside a passing result.
type Result =
    | { status: "match"; original: Original }
    | { status: "accepted-by-ml"; original: Mismatch; meta: ComparisonMeta }
    | { status: "different"; original: Mismatch; meta?: ComparisonMeta; diffRects?: CoordBounds[] };

function parseRatio(value: string): number {
    const percent = value.endsWith("%") ? parseFloat(value.slice(0, -1)) : NaN;

    if (Number.isNaN(percent)) {
        throw new Error(`Invalid ignoreDiffPixelCount value: got ${value}, but expected number or '\${number}%'`);
    }

    if (percent > 100 || percent < 0) {
        throw new Error("Invalid ignoreDiffPixelCount value: percent should be in range between 0 and 100");
    }

    return percent / 100;
}

function withinAllowance(
    { differentPixels, totalPixels }: Pick<Original, "differentPixels" | "totalPixels">,
    limit: Options["ignoreDiffPixelCount"],
): boolean {
    if (typeof limit === "string") {
        return differentPixels / totalPixels <= parseRatio(limit);
    }

    return limit !== undefined && differentPixels <= limit;
}

export async function compareScreenshots(
    reference: Buffer,
    actual: Buffer,
    current: Image,
    { compareOptions, ignoreDiffPixelCount, updateRefs, model }: Options,
): Promise<Result> {
    const original: Original = await Image.compare(reference, actual, compareOptions);

    if (withinAllowance(original, ignoreDiffPixelCount) || original.equal) {
        return { status: "match", original };
    }

    if (updateRefs) {
        return { status: "different", original };
    }

    // Rounding can affect every screenshot, even when ML is disabled.
    const alignment = await verticalDrift.tryAlign(reference, actual, current, original, compareOptions);

    if (alignment && (alignment.equal || withinAllowance(alignment, ignoreDiffPixelCount))) {
        return { status: "match", original };
    }

    if (!model) {
        return { status: "different", original };
    }

    // An aligned pair already has matching dimensions.
    if (!alignment) {
        const refSize = original.metaInfo?.refImg?.size;
        const size = current.getSize();

        if (!refSize || refSize.width !== size.width || refSize.height !== size.height) {
            return { status: "different", original };
        }
    }

    const [mlReference, mlActual] = alignment?.getMlInputs() ?? [reference, actual];
    const result = await mlDiff.compare(mlReference, mlActual, model);
    const referenceOffsetY = alignment?.referenceOffsetY ?? 0;
    const meta: ComparisonMeta = { mlModel: model };

    if (referenceOffsetY) {
        meta.referenceOffsetY = referenceOffsetY;
    }

    if (result.equal) {
        return { status: "accepted-by-ml", original, meta };
    }

    if (result.diffRects) {
        const diffRects = verticalDrift.reportRects(result.diffRects, referenceOffsetY);

        return { status: "different", original, meta, diffRects };
    }

    return { status: "different", original };
}
