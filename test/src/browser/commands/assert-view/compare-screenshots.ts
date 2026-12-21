import sinon from "sinon";
import { compareScreenshots } from "src/browser/commands/assert-view/compare-screenshots";
import { Image } from "src/image";
import mlDiff from "src/ml-diff";
import { grayscale } from "./fixtures/grayscale";

describe("assertView screenshot comparison", () => {
    const sandbox = sinon.createSandbox();
    const model = "default@1";
    const compareOptions = { compareOpts: { strict: true, ignoreAntialiasing: false } };
    const reference = grayscale(12, 4, (_, y) => (y + 1) * 40);

    afterEach(() => sandbox.restore());

    for (const [reason, actual] of [
        ["different widths", grayscale(13, 4, () => 0)],
        ["a taller reference with unknown DPR", grayscale(12, 3, () => 0)],
        ["a taller actual with unknown DPR", grayscale(12, 5, () => 0)],
    ] as const) {
        it(`skips ML for ${reason}`, async () => {
            const compare = sandbox.stub(mlDiff, "compare");
            const result = await compareScreenshots(reference, actual, new Image(actual), { compareOptions, model });

            assert.equal(result.status, "different");
            assert.notCalled(compare);
        });
    }

    // Both cases leave the same 12×4 overlap after trimming the first row of the actual image.
    const shifted = grayscale(12, 5, (_, y) => y * 40);
    const changed = grayscale(12, 5, (x, y) => (x === 5 && y === 2 ? 255 : y * 40));
    const options = { ...compareOptions, pixelRatio: 1 };

    for (const [kind, ref] of [
        ["a one-row shift", grayscale(12, 5, (_, y) => (y + 1) * 40)],
        ["a height mismatch", reference],
    ] as const) {
        it(`accepts an exact overlap for ${kind} with ML disabled`, async () => {
            const result = await compareScreenshots(ref, shifted, new Image(shifted), { compareOptions: options });

            assert.equal(result.status, "match");
            assert.isFalse(result.original.equal);
        });

        for (const limit of [1, "3%"] as const) {
            it(`skips ML when the overlap for ${kind} is within ${limit}`, async () => {
                const compare = sandbox.stub(mlDiff, "compare");
                const result = await compareScreenshots(ref, changed, new Image(changed), {
                    compareOptions: options,
                    ignoreDiffPixelCount: limit,
                    model,
                });

                assert.equal(result.status, "match");
                assert.notCalled(compare);
            });
        }

        it(`uses the overlap ratio for ${kind} and returns highlights in original coordinates`, async () => {
            const compare = sandbox.stub(mlDiff, "compare").resolves({
                equal: false,
                diffRects: [{ left: 5, top: 1, right: 5, bottom: 1 }],
            });

            // One pixel exceeds 2% of the overlap (1/48), but would fit in 2% of the full image (1/60).
            const result = await compareScreenshots(ref, changed, new Image(changed), {
                compareOptions: options,
                ignoreDiffPixelCount: "2%",
                model,
            });

            assert.calledOnce(compare);
            const [mlRef, mlActual] = compare.firstCall.args;
            const overlap = await Image.compare(mlRef, mlActual, compareOptions);

            assert.include(overlap, { differentPixels: 1, totalPixels: 48 });
            assert.include(result.original, { differentPixels: 60, totalPixels: 60 });
            assert.deepInclude(result, {
                status: "different",
                meta: { mlModel: model, referenceOffsetY: -1 },
                diffRects: [{ left: 5, top: 2, right: 5, bottom: 2 }],
            });
        });
    }
});
