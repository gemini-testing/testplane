"use strict";

const assert = require("node:assert/strict");
const { readFile } = require("node:fs/promises");
const { createRequire } = require("node:module");
const os = require("node:os");
const { resolve } = require("node:path");
const { performance } = require("node:perf_hooks");

const warmups = 5;
const samples = 24;

async function main() {
    const [imageModulePath, candidatePath, referencePath, currentPath] = process.argv.slice(2);
    assert(
        currentPath,
        "Usage: node scripts/benchmark-image-compare.cjs IMAGE_MODULE CANDIDATE REFERENCE.png CURRENT.png",
    );
    const imageModule = resolve(imageModulePath);
    const candidateEntry = require.resolve(resolve(candidatePath));
    const requireCandidateSibling = createRequire(candidateEntry);
    const proxyquire = requireCandidateSibling("proxyquire").noCallThru();
    const { PNG } = requireCandidateSibling("pngjs");
    const implementations = [
        require(imageModule),
        proxyquire(imageModule, { "looks-same": require(candidateEntry) }),
    ].map(module => module.Image ?? module);
    const [reference, current] = await Promise.all([readFile(referencePath), readFile(currentPath)]);
    const opts = {
        canHaveCaret: false,
        tolerance: 2.3,
        antialiasingTolerance: 6,
        compareOpts: { shouldCluster: true, createDiffImage: true },
    };

    async function compare(index, image, encode) {
        const { diffImage, ...meta } = await implementations[index].compare(reference, image, opts);
        const png = encode && diffImage ? await diffImage.createBuffer("png") : null;
        return { meta, png };
    }

    console.log(
        `${process.platform} ${process.arch}, ${os.cpus()[0].model}, Node ${
            process.version
        }; ${warmups} warmups, ${samples} samples`,
    );
    const rows = [];
    for (const [scenario, image, encode] of [
        ["identical PNG", reference, false],
        ["changed PNG, compare", current, false],
        ["changed PNG, compare and encode diff", current, true],
    ]) {
        const expected = await compare(0, image, encode);
        const actual = await compare(1, image, encode);
        assert.deepEqual(actual.meta, expected.meta);
        assert.equal(Boolean(actual.png), Boolean(expected.png));
        const sameBytes = encode && expected.png ? actual.png.equals(expected.png) : null;
        if (encode && expected.png) {
            const pixelData = png => {
                const { width, height, data } = PNG.sync.read(png);
                return { width, height, data };
            };
            assert.deepEqual(pixelData(actual.png), pixelData(expected.png));
        }
        const timings = [[], []];
        for (let i = 0; i < warmups + samples; i++) {
            for (const index of i % 2 ? [1, 0] : [0, 1]) {
                const start = performance.now();
                await compare(index, image, encode);
                if (i >= warmups) timings[index].push(performance.now() - start);
            }
        }
        const [before, after] = timings.map(values => {
            values.sort((a, b) => a - b);
            return (values[samples / 2 - 1] + values[samples / 2]) / 2;
        });
        rows.push({
            scenario,
            "looks-same p50 ms": before.toFixed(3),
            "candidate p50 ms": after.toFixed(3),
            speedup: `${(before / after).toFixed(2)}x`,
            "same PNG bytes": sameBytes ?? "-",
        });
    }
    console.table(rows);
}

main().catch(error => {
    console.error(error);
    process.exitCode = 1;
});
