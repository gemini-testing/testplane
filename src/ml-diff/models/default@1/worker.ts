import { on } from "node:events";
import { parentPort, type MessagePort } from "node:worker_threads";
import { decodeScreenshot } from "../../decode";
import { compare } from "./compare";
import { loadModel } from "./weights";

import type { WorkerRequest, WorkerResponse } from "../../types";

const model = loadModel();

async function handle({ id, reference, actual }: WorkerRequest): Promise<WorkerResponse> {
    try {
        const [ref, act] = await Promise.all([decodeScreenshot(reference), decodeScreenshot(actual)]);

        return { id, result: compare(model, ref, act) };
    } catch (error) {
        return { id, error: String(error) };
    }
}

// Decode one pair at a time, even if requests queue up while the PNG module loads.
async function run(port: MessagePort): Promise<void> {
    for await (const [message] of on(port, "message")) {
        port.postMessage(await handle(message));
    }
}

if (parentPort) {
    void run(parentPort);
}
