"use strict";

const { Image } = require("src/image");
const { tryAlign, reportRects } = require("src/browser/commands/assert-view/vertical-drift");
const { grayscale } = require("./fixtures/grayscale");

describe("assertView vertical drift", () => {
    const sandbox = sinon.createSandbox();
    const strict = { compareOpts: { strict: true, ignoreAntialiasing: false } };
    const width = 12;
    const png = (rows, columns = width) =>
        grayscale(columns, rows.length, (x, y) => (Array.isArray(rows[y]) ? rows[y][x] : rows[y]));

    const align = async (a, b, pixelRatio, options = strict) => {
        const reference = png(a);
        const actual = png(b);
        const opts = { ...options, pixelRatio };
        const original = await Image.compare(reference, actual, opts);

        assert.isFalse(original.equal);

        return tryAlign(reference, actual, new Image(actual), original, opts);
    };

    afterEach(() => sandbox.restore());

    for (const dpr of [1, 2, 3]) {
        it("aligns every eligible height and offset in either direction at DPR " + dpr, async () => {
            const short = [10, 20, 30, 40];
            const edge = Array.from({ length: width }, (_, x) => x);
            for (let delta = 1; delta <= dpr; delta++) {
                for (let top = 0; top <= delta; top++) {
                    const tall = [...Array(top).fill(edge), ...short, ...Array(delta - top).fill(edge)];
                    for (const [ref, curr] of [
                        [tall, short],
                        [short, tall],
                    ]) {
                        const result = await align(ref, curr, dpr);

                        assert.isTrue(result.equal);
                        assert.equal(result.referenceOffsetY, ref === tall ? top : -top);
                        assert.equal(result.differentPixels, 0);
                        assert.equal(result.height, short.length);
                    }
                }
            }
        });
    }

    it("uses the configured looks-same tolerance on the best overlap", async () => {
        const reference = [255, 12, 24, 36, 48];
        const actual = [12, 24, 37, 48];

        assert.isFalse((await align(reference, actual, 1)).equal);
        assert.isTrue((await align(reference, actual, 1, { tolerance: 3 })).equal);
    });

    it("gives ML the same inner crop as looks-same with either image taller", async () => {
        const tall = [240, 10, 20, 30, 40, 255];
        const short = [10, 20, 31, 40];
        const cropped = png(tall.slice(1, -1));

        for (const [ref, curr] of [
            [tall, short],
            [short, tall],
        ]) {
            const result = await align(ref, curr, 3);
            const pair = result.getMlInputs();
            const encoded = await Image.compare(...pair, strict);

            assert.equal(result.referenceOffsetY, ref === tall ? 1 : -1);
            assert.equal(result.differentPixels, width);
            assert.equal(result.totalPixels, width * short.length);
            assert.equal(encoded.differentPixels, result.differentPixels);
            assert.equal(encoded.totalPixels, result.totalPixels);
            assert.isTrue((await Image.compare(pair[ref === tall ? 0 : 1], cropped, strict)).equal);
            assert.deepEqual(pair[ref === short ? 0 : 1], png(short));
        }
    });

    it("restores exact rectangle bounds without expanding them to whole rows of tiles", () => {
        const rects = [
            { left: 0, top: 0, right: 31, bottom: 31 },
            { left: 32, top: 32, right: 43, bottom: 44 },
        ];

        assert.strictEqual(reportRects(rects, 2), rects);
        assert.strictEqual(reportRects(rects, 0), rects);
        assert.deepEqual(reportRects(rects, -2), [
            { left: 0, top: 2, right: 31, bottom: 33 },
            { left: 32, top: 34, right: 43, bottom: 46 },
        ]);
    });

    it("keeps the smallest top trim on a tie", async () => {
        const result = await align([10, 10], [20], 1);

        assert.isFalse(result.equal);
        assert.equal(result.referenceOffsetY, 0);
    });

    it("skips differing widths", async () => {
        const reference = png([10, 20, 30]);
        const actual = png([20, 30], width + 1);
        const opts = { ...strict, pixelRatio: 3 };
        const original = await Image.compare(reference, actual, opts);

        assert.isUndefined(await tryAlign(reference, actual, new Image(actual), original, opts));
    });

    it("skips height gaps above the current DPR or when the DPR is unknown", async () => {
        const short = [20, 40],
            tall = [60, ...short];

        assert.isTrue((await align(tall, short, 1.5)).equal);
        for (const dpr of [1, 1.5, undefined, Infinity, NaN, 0, -1]) {
            assert.isUndefined(await align([80, ...tall], short, dpr));
        }
    });

    describe("equal-size screenshots", () => {
        it("preserves the original looks-same result when the shifted comparison passes", async () => {
            const ref = png([10, 20, 30, 40, 50]);
            const actual = png([0, 10, 20, 30, 40]);
            const opts = { compareOpts: { ...strict.compareOpts, shouldCluster: true, clustersSize: 1 } };
            const original = await Image.compare(ref, actual, opts);
            const { diffImage, ...expected } = await Image.compare(ref, actual, opts);
            const shift = await tryAlign(ref, actual, new Image(actual), original, opts);

            assert.isTrue(shift.equal);
            const { diffImage: actualDiff, ...result } = original;
            assert.deepEqual(result, expected);
            assert.deepEqual(await actualDiff.createBuffer("png"), await diffImage.createBuffer("png"));
        });

        it("checks a one-row shift in either direction exactly once, independently of DPR", async () => {
            const a = [10, 20, 30, 40, 50];
            const b = [0, ...a.slice(0, -1)];
            const compare = sandbox.spy(Image, "compare");

            for (const [ref, curr, dpr, offset] of [
                [a, b, 3, -1],
                [b, a, undefined, 1],
            ]) {
                const shift = await align(ref, curr, dpr);

                assert.calledTwice(compare);
                assert.isTrue(shift.equal);
                assert.equal(shift.referenceOffsetY, offset);
                assert.equal(shift.height, 4);
                compare.resetHistory();
            }
        });

        it("skips the full retry on unrelated differences or a single-row image", async () => {
            const compare = sandbox.spy(Image, "compare");

            assert.isUndefined(await align([10, 20, 30, 40], [10, 90, 30, 40], 1));
            assert.isUndefined(await align([10], [20], 1));
            assert.calledTwice(compare);
        });

        it("samples stationary content around a moving element before retrying", async () => {
            const ref = [255, 7, 10, 20, 30, 40, 255, 255, 81, 90];
            const actual = [255, 7, 0, 10, 20, 30, 255, 255, 81, 90];
            const compare = sandbox.spy(Image, "compare");

            assert.isUndefined(await align(ref, actual, 1));
            assert.calledOnce(compare);
        });

        it("detects a shift far from the top of an otherwise blank screenshot", async () => {
            const ref = Array(1080).fill(255);
            ref[938] = 0;
            const shift = await align(ref, [255, ...ref.slice(0, -1)], 1);

            assert.isTrue(shift.equal);
            assert.equal(shift.referenceOffsetY, -1);
        });

        it("discards a promising shift when the full diff stays the same or gets worse", async () => {
            const compare = sandbox.spy(Image, "compare");

            for (const length of [4, 5]) {
                // The probe sees only a shifted block. A distant stationary block would move on retry.
                const tail = Array.from({ length }, (_, x) => 50 + x);
                const reference = [10, 20, 30, 40, 40, 40, 40, ...tail];
                const actual = [0, 10, 20, 30, 40, 40, 40, ...tail];

                assert.isUndefined(await align(reference, actual, 2));
                assert.calledTwice(compare);
                compare.resetHistory();
            }
        });

        it("gives ML exactly the improved overlap, including the remaining change", async () => {
            const shift = await align([10, 20, 30, 40, 50], [0, 10, 20, 31, 40], 1);
            const [ref, curr] = shift.getMlInputs();

            assert.isFalse(shift.equal);
            assert.isTrue((await Image.compare(ref, png([10, 20, 30, 40]), strict)).equal);
            assert.isTrue((await Image.compare(curr, png([10, 20, 31, 40]), strict)).equal);
            assert.equal((await Image.compare(ref, curr, strict)).differentPixels, width);
        });
    });
});
