import createDebug from "debug";
import models from "./models.json";
import { createWorkerCompare } from "./worker-client";

import type { Compare, ComparisonResult } from "./types";

const debug = createDebug("testplane:screenshots:ml-diff");
const registry: Record<string, Record<string, string>> = models;
const workers = new Map<string, Compare>();

function resolveModel(value: unknown): string | false {
    if (value === undefined || value === false) {
        return false;
    }

    const selector = value === true ? "default@latest" : value;
    const match = typeof selector === "string" && /^([a-z][a-z0-9-]*)@(latest|[1-9]\d*)$/.exec(selector);

    if (match && Object.hasOwn(registry, match[1])) {
        const [, name, requested] = match;
        const versions = registry[name];
        const version = requested === "latest" ? Math.max(...Object.keys(versions).map(Number)) : requested;

        if (Object.hasOwn(versions, version)) {
            return `${name}@${version}`;
        }
    }

    const available = Object.entries(registry).flatMap(([name, versions]) =>
        Object.keys(versions).map(version => `${name}@${version}`),
    );

    throw new TypeError(`Unsupported useMlDiffModel "${value}". Available models: ${available.join(", ")}`);
}

async function compare(reference: Buffer, actual: Buffer, model: string): Promise<ComparisonResult> {
    try {
        let run = workers.get(model);

        if (!run) {
            const [name, version] = model.split("@");

            run = createWorkerCompare(require.resolve(registry[name][version]));
            workers.set(model, run);
        }

        const result = await run(reference, actual);

        debug("%s: %s score=%s", model, result.reason, result.score);

        return result;
    } catch (error) {
        debug("Keeping looks-same mismatch: %s", error);

        return { equal: false };
    }
}

export = { resolveModel, compare };
