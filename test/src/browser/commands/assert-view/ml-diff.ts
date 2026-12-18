import fs from "node:fs";
import path from "node:path";
import mlDiff from "src/ml-diff";
import { grayscale } from "./fixtures/grayscale";

const { compare, resolveModel } = mlDiff;

describe("assertView ML diff engine", () => {
    const read = (name: string): Buffer =>
        fs.readFileSync(path.join(__dirname, "fixtures/browser-update", name + ".png"));
    const rectangle = (right: number, edgeShade: number, leadingRows = 0): Buffer =>
        grayscale(64, 64 + leadingRows, (x, y) => {
            if (x < 16 || x > right || y < 16 + leadingRows || y >= 48 + leadingRows) {
                return 255;
            }

            return x === right ? edgeShade : 20;
        });

    it("suppresses reviewed table and video frame rendering noise", async () => {
        for (const prefix of ["reviewed-noise", "frame-noise"]) {
            const result = await compare(read(prefix + "-old"), read(prefix + "-new"), "default@1");

            assert.include(result, { equal: true, reason: "rendering-noise" });
            assert.notProperty(result, "diffRects");
        }
    });

    it("highlights only the digit change in a noisy table", async () => {
        const control = read("changed-digit");
        const result = await compare(read("reviewed-noise-old"), control, "default@1");

        assert.isFalse(result.equal);
        assert.deepEqual(result.diffRects, [{ left: 448, top: 96, right: 479, bottom: 127 }]);
    });

    it("tolerates a faint tint and highlights all changed tiles for a stronger shift without local positives", async () => {
        const gray = (shade: number): Buffer => grayscale(64, 64, () => shade);

        assert.isTrue((await compare(gray(120), gray(123), "default@1")).equal);
        const result = await compare(gray(120), gray(136), "default@1");

        assert.include(result, { equal: false, reason: "structure" });
        assert.deepEqual(result.diffRects, [
            { left: 0, top: 0, right: 31, bottom: 31 },
            { left: 32, top: 0, right: 63, bottom: 31 },
            { left: 0, top: 32, right: 31, bottom: 63 },
            { left: 32, top: 32, right: 63, bottom: 63 },
        ]);
    });

    it("clips highlights to the last pixel on both axes", async () => {
        const reference = grayscale(37, 35, () => 255);
        const changed = grayscale(37, 35, (x, y) => (x >= 32 && y >= 32 ? 0 : 255));
        const result = await compare(reference, changed, "default@1");

        assert.deepEqual(result.diffRects, [{ left: 32, top: 32, right: 36, bottom: 34 }]);
    });

    it("accepts noisy price text but locates a missing minus in the same rendering", async () => {
        const reference = read("price-old");
        const control = await compare(reference, read("price-new"), "default@1");
        const changed = await compare(reference, read("price-minus-removed"), "default@1");

        assert.include(control, { equal: true, reason: "rendering-noise" });
        assert.notProperty(control, "diffRects");
        assert.include(changed, { equal: false, reason: "missing-shape", score: null });
        assert.deepEqual(changed.diffRects, [{ left: 0, top: 32, right: 31, bottom: 63 }]);
    });

    it("distinguishes a missing horizontal line from a one-pixel shift", async () => {
        const rule = (row: number): Buffer => grayscale(64, 64, (_, y) => (y === row ? 30 : 255));
        const reference = rule(16);

        assert.isTrue((await compare(reference, rule(17), "default@1")).equal);

        const removed = await compare(reference, rule(-1), "default@1");

        assert.include(removed, { equal: false, reason: "missing-line", score: null });
        assert.deepEqual(removed.diffRects, [
            { left: 0, top: 0, right: 31, bottom: 31 },
            { left: 32, top: 0, right: 63, bottom: 31 },
        ]);
    });

    it("flags a one-pixel change to the corner radius", async () => {
        const rounded = (radius: number): Buffer => {
            const inset = (p: number): number => Math.max(0, radius - Math.min(p, 63 - p) - 0.5);

            return grayscale(64, 64, (x, y) => (Math.hypot(inset(x), inset(y)) <= radius ? 135 : 255));
        };
        const result = await compare(rounded(5), rounded(6), "default@1");

        assert.include(result, { equal: false, reason: "corners" });
    });

    it("catches an extra stroke in a line shifted by one pixel", async () => {
        const line = (shift: number, edited: boolean): Buffer =>
            grayscale(128, 64, (x, y) => {
                const col = x - 10;
                const row = y - 16 - shift;

                if (col < 0 || col >= 108 || row < 0 || row >= 13) {
                    return 255;
                }

                if (edited && col >= 9 && col < 13 && row >= 6 && row < 8) {
                    return 5;
                }

                return col % 6 === 0 || (col % 6 < 3 && row % 4 < 2) ? 5 : 255;
            });
        const reference = line(0, false);

        assert.isTrue((await compare(reference, line(1, false), "default@1")).equal);
        const result = await compare(reference, line(1, true), "default@1");

        assert.include(result, { equal: false, reason: "translated-stroke" });
    });

    it("keeps a mismatch on unsupported input and continues serving comparisons", async () => {
        const image = rectangle(48, 160);

        assert.deepEqual(await compare(image, Buffer.from("invalid"), "default@1"), { equal: false });
        assert.isTrue((await compare(image, image, "default@1")).equal);
    });

    it("returns the pixel bounds of the moved edge in the full image", async () => {
        const result = await compare(rectangle(48, 160), rectangle(40, 160), "default@1");

        assert.isFalse(result.equal);
        assert.deepEqual(result.diffRects, [
            { left: 32, top: 0, right: 63, bottom: 31 },
            { left: 32, top: 32, right: 63, bottom: 63 },
        ]);
        assert.notProperty(await compare(rectangle(48, 160), rectangle(48, 160, 1), "default@1"), "diffRects");
    });

    it("rejects unequal dimensions in either direction, even for one blank row", async () => {
        const taller = rectangle(48, 160, 1);
        const shorter = rectangle(48, 160);

        const mismatch = { equal: false, reason: "dimensions", score: null };

        assert.deepEqual(await compare(taller, shorter, "default@1"), mismatch);
        assert.deepEqual(await compare(shorter, taller, "default@1"), mismatch);
        assert.deepEqual(
            await compare(
                shorter,
                grayscale(65, 64, () => 255),
                "default@1",
            ),
            mismatch,
        );
    });

    it("resolves aliases and rejects unknown model names and versions", () => {
        for (const selector of [true, "default@latest", "default@1"]) {
            assert.equal(resolveModel(selector), "default@1");
        }

        for (const selector of [false, undefined]) {
            assert.isFalse(resolveModel(selector));
        }

        for (const selector of ["default", "other@latest", "default@2", "default@01", null, 1]) {
            assert.throws(() => resolveModel(selector), /Available models: default@1/);
        }
    });
});
