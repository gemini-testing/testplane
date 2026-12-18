// node -r ts-node/register src/ml-diff/scripts/pack.ts < model.json > model.br
import { readFileSync } from "node:fs";
import { FORESTS } from "../models/default@1/weights";
import { pack, restoreForest, unpack } from "../tree-format";

import type { TrainedForest } from "../tree-format";

type Model = Record<(typeof FORESTS)[number], TrainedForest>;
type ExportedModel = Model & { continuation: TrainedForest & { scale: number } };

const model: ExportedModel = JSON.parse(readFileSync(0, "utf8"));
const { continuation } = model;

// The second stage was trained on scores from the quantized first stage.
// Reproduce its rounding before scaling the leaves and merging into one forest.
const initial = unpack(["pair"], pack(["pair"], { pair: model.pair }));
const prefix = restoreForest(initial.pair, continuation.scale);

model.pair = {
    base: prefix.base + continuation.base,
    trees: [...prefix.trees, ...continuation.trees],
};

process.stdout.write(pack(FORESTS, model));
