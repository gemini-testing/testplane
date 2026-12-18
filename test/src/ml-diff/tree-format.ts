import { brotliCompressSync, brotliDecompressSync } from "node:zlib";
import { margin, pack, restoreForest, unpack } from "src/ml-diff/tree-format";

import type { Tree } from "src/ml-diff/tree-format";

describe("ML tree format", () => {
    const leaf = (value: number): Tree => ({ value });
    const split = (feature: number, left: Tree, right: Tree): Tree => ({ feature, threshold: 0.125, left, right });

    it("matches the Python wire format, including rounding half-integers to even", () => {
        // Two trees, unit leaf scale. The second tree splits on the last feature.
        const expected = Buffer.from(
            "000000000000e0bf000000000000f03f0200040001000300000001000000c2ff00000000000000000000c03fff7f0200fcff",
            "hex",
        );
        const pair = { base: -0.5, trees: [leaf(32767), split(1023, leaf(2.5), leaf(-3.5))] };
        const bytes = pack(["pair"], { pair });

        assert.deepEqual(brotliDecompressSync(bytes), expected);

        const model = unpack(["pair"], bytes);
        const features = new Float32Array(1024);

        features[1023] = 0.125;
        assert.equal(margin(model.pair, features), -0.5 + 32767 + 2);

        features[1023] = 0.126;
        assert.equal(margin(model.pair, features), -0.5 + 32767 - 4);
    });

    it("uses forest order and tree-relative offsets for nested branches", () => {
        const first = { base: 1, trees: [leaf(0)] };
        const second = { base: 0, trees: [leaf(0), split(0, leaf(0), split(1, leaf(-0.25), leaf(0.25)))] };
        const names = ["first", "second"] as const;
        const bytes = pack(names, { second, first });
        const model = unpack(names, bytes);

        assert.equal(margin(model.first, new Float32Array()), 1);
        assert.equal(margin(model.second, Float64Array.of(0, 0)), 0);
        assert.equal(margin(model.second, Float64Array.of(1, 0)), -0.25);
        assert.equal(margin(model.second, Float64Array.of(1, 1)), 0.25);
        assert.throws(() => unpack(["first"], bytes), /Invalid model size/);
    });

    it("rescales quantized leaves and the base without scaling split thresholds", () => {
        const pair = { base: 2, trees: [leaf(32767), split(1023, leaf(2.5), split(0, leaf(-3.5), leaf(7)))] };
        const { pair: frozen } = unpack(["pair"], pack(["pair"], { pair }));

        assert.deepEqual(restoreForest(frozen, 0.5), {
            base: 1,
            trees: [leaf(16383.5), split(1023, leaf(1), split(0, leaf(-2), leaf(3.5)))],
        });
    });

    it("rejects out-of-range splits and scores before they can corrupt other nodes", () => {
        const encode = (tree: Tree): Buffer => pack(["pair"], { pair: { base: 0, trees: [tree] } });
        let tree = leaf(0);

        for (let i = 0; i < 32; i++) {
            tree = split(0, tree, leaf(0));
        }

        assert.throws(() => encode(tree), /Right child index/);
        assert.throws(() => encode(split(1024, leaf(0), leaf(1))), /Invalid tree split/);
        assert.throws(() => encode(leaf(NaN)), /Invalid leaf/);
    });

    it("rejects inconsistent forest headers", () => {
        const bytes = brotliCompressSync(Buffer.alloc(24));

        assert.throws(() => unpack(["pair"], bytes), /Invalid forest header/);
    });
});
