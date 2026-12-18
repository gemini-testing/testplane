import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { unpack } from "../../tree-format";

import type { Forest } from "../../tree-format";

// This order is part of the default@1 format.
export const FORESTS = ["local", "patch", "window", "ink", "component", "pair", "region"] as const;
export type Model = Record<(typeof FORESTS)[number], Forest>;

const CHECKSUM = "85762fe78d87d705bdda537d843989245d60522355a03f9950bc4f03aa8d80fa";

export function loadModel(): Model {
    const bytes = readFileSync(join(__dirname, "model.br"));

    if (createHash("sha256").update(bytes).digest("hex") !== CHECKSUM) {
        throw new Error("Invalid default@1 weights");
    }

    return unpack(FORESTS, bytes);
}
