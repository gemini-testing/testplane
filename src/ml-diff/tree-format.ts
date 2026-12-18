/* eslint-disable no-bitwise */
import { brotliCompressSync, brotliDecompressSync } from "node:zlib";

// The training process exports ordinary JSON. Only this module knows the binary layout.
export type Tree = { value: number } | { feature: number; threshold: number; left: Tree; right: Tree };

export interface Forest {
    base: number;
    roots: Uint16Array;
    codes: Uint16Array;
    values: Float64Array;
}

export interface TrainedForest {
    base: number;
    trees: Tree[];
}

// Little-endian header, then root offsets (u16), node codes (u16), split
// thresholds (f64) and scaled leaf values (i16), each in traversal order.
const HEADER = { base: 0, scale: 8, trees: 16, nodes: 18, splits: 20, leaves: 22, size: 24 };
const WORD_BYTES = Uint16Array.BYTES_PER_ELEMENT;
const THRESHOLD_BYTES = Float64Array.BYTES_PER_ELEMENT;
const LEAF = 0;
// A 16-bit split stores the feature index in the high bits and the right
// child's offset within this tree in the low bits.
const RIGHT_BITS = 6;
const RIGHT_MASK = (1 << RIGHT_BITS) - 1;
const FEATURE_LIMIT = 1 << (16 - RIGHT_BITS);
const MAX_LEAF = 0x7fff; // Largest positive signed 16-bit value.

// Match NumPy's round-to-nearest-even when exporting scaled leaf values.
function roundToEven(value: number): number {
    const lower = Math.floor(value);

    if (value - lower === 0.5) {
        return lower % 2 === 0 ? lower : lower + 1;
    }

    return Math.round(value);
}

function packForest({ base, trees }: TrainedForest): Buffer {
    const roots: number[] = [];
    const codes: number[] = [];
    const thresholds: number[] = [];
    const leaves: number[] = [];
    let peak = 0;

    function visit(node: Tree, root: number): void {
        if ("value" in node) {
            if (!Number.isFinite(node.value)) {
                throw new Error("Invalid leaf value");
            }

            peak = Math.max(peak, Math.abs(node.value));
            codes.push(LEAF);
            leaves.push(node.value);

            return;
        }

        const { feature, threshold, left, right } = node;

        if (!Number.isInteger(feature) || feature < 0 || feature >= FEATURE_LIMIT || !Number.isFinite(threshold)) {
            throw new Error("Invalid tree split");
        }

        // Preorder makes the left child implicit. The right child's index is
        // relative to this tree's root, so a split fits in a single uint16.
        const index = codes.length;

        codes.push(0);
        thresholds.push(threshold);
        visit(left, root);

        const rightIndex = codes.length - root;

        if (rightIndex > RIGHT_MASK) {
            throw new Error("Right child index exceeds the six-bit limit");
        }

        codes[index] = (feature << RIGHT_BITS) | rightIndex;
        visit(right, root);
    }

    if (!Number.isFinite(base) || !Array.isArray(trees) || !trees.length) {
        throw new Error("Invalid forest");
    }

    for (const tree of trees) {
        roots.push(codes.length);
        visit(tree, codes.length);
    }

    const scale = peak === 0 ? 1 : peak / MAX_LEAF;
    const size =
        HEADER.size + WORD_BYTES * (roots.length + codes.length + leaves.length) + THRESHOLD_BYTES * thresholds.length;
    const bytes = Buffer.alloc(size);

    bytes.writeDoubleLE(base, HEADER.base);
    bytes.writeDoubleLE(scale, HEADER.scale);
    bytes.writeUInt16LE(roots.length, HEADER.trees);
    bytes.writeUInt16LE(codes.length, HEADER.nodes);
    bytes.writeUInt16LE(thresholds.length, HEADER.splits);
    bytes.writeUInt16LE(leaves.length, HEADER.leaves);

    let offset = HEADER.size;

    for (const root of roots) {
        offset = bytes.writeUInt16LE(root, offset);
    }

    for (const code of codes) {
        offset = bytes.writeUInt16LE(code, offset);
    }

    for (const threshold of thresholds) {
        offset = bytes.writeDoubleLE(threshold, offset);
    }

    for (const leaf of leaves) {
        offset = bytes.writeInt16LE(roundToEven(leaf / scale), offset);
    }

    return bytes;
}

export function pack<Name extends string>(names: readonly Name[], forests: Record<Name, TrainedForest>): Buffer {
    return brotliCompressSync(Buffer.concat(names.map(name => packForest(forests[name]))));
}

export function unpack<Name extends string>(names: readonly Name[], bytes: Buffer): Record<Name, Forest> {
    const data = brotliDecompressSync(bytes);
    const model = {} as Record<Name, Forest>;
    let offset = 0;

    for (const name of names) {
        const base = data.readDoubleLE(offset + HEADER.base);
        const scale = data.readDoubleLE(offset + HEADER.scale);
        const treeCount = data.readUInt16LE(offset + HEADER.trees);
        const nodeCount = data.readUInt16LE(offset + HEADER.nodes);
        const splits = data.readUInt16LE(offset + HEADER.splits);
        const leaves = data.readUInt16LE(offset + HEADER.leaves);

        if (!treeCount || leaves !== splits + treeCount || nodeCount !== splits + leaves) {
            throw new Error(`Invalid forest header for ${name}`);
        }

        offset += HEADER.size;
        const roots = new Uint16Array(treeCount);
        const codes = new Uint16Array(nodeCount);
        const values = new Float64Array(nodeCount);

        for (let i = 0; i < treeCount; i++, offset += WORD_BYTES) {
            roots[i] = data.readUInt16LE(offset);
        }

        for (let i = 0; i < nodeCount; i++, offset += WORD_BYTES) {
            codes[i] = data.readUInt16LE(offset);
        }

        // Interleave thresholds and unscaled scores once, so each node has a single value at inference.
        let thresholdOffset = offset;

        offset += THRESHOLD_BYTES * splits;

        for (let i = 0; i < nodeCount; i++) {
            if (codes[i] === LEAF) {
                values[i] = data.readInt16LE(offset) * scale;
                offset += WORD_BYTES;
            } else {
                values[i] = data.readDoubleLE(thresholdOffset);
                thresholdOffset += THRESHOLD_BYTES;
            }
        }

        model[name] = { base, roots, codes, values };
    }

    if (offset !== data.length) {
        throw new Error("Invalid model size");
    }

    return model;
}

// Reconstruct trainable trees from the deployed (quantized) scores when
// continuing a forest. Keep node encoding details out of the training exporter.
export function restoreForest({ base, roots, codes, values }: Forest, scale = 1): TrainedForest {
    function restore(node: number, root: number): Tree {
        if (codes[node] === LEAF) {
            return { value: values[node] * scale };
        }

        return {
            feature: codes[node] >> RIGHT_BITS,
            threshold: values[node],
            left: restore(node + 1, root),
            right: restore(root + (codes[node] & RIGHT_MASK), root),
        };
    }

    return { base: base * scale, trees: Array.from(roots, root => restore(root, root)) };
}

export function margin({ base, roots, codes, values }: Forest, features: Float32Array | Float64Array): number {
    let score = base;

    for (const root of roots) {
        let node = root;

        while (codes[node] !== LEAF) {
            const feature = codes[node] >> RIGHT_BITS;
            const right = root + (codes[node] & RIGHT_MASK);

            node = features[feature] <= values[node] ? node + 1 : right;
        }

        score += values[node];
    }

    return score;
}
