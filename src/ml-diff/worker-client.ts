import { Worker } from "node:worker_threads";

import type { Compare, ComparisonResult, WorkerResponse } from "./types";

interface PendingRequest {
    resolve: (result: ComparisonResult) => void;
    reject: (error: Error) => void;
}

const MAX_PENDING = 32;

// One lazy worker per selected model. Only keep the process alive while requests are outstanding.
export function createWorkerCompare(workerPath: string): Compare {
    let current: Worker | undefined;
    let nextId = 0;
    const pending = new Map<number, PendingRequest>();

    function start(): Worker {
        // Source tests use ts-node. Installed workers are plain CommonJS.
        const execArgv = workerPath.endsWith(".ts") ? ["-r", "ts-node/register/transpile-only"] : undefined;
        const worker = new Worker(workerPath, { execArgv });

        function stopped(error: Error): void {
            if (worker !== current) {
                return;
            }

            current = undefined;

            for (const request of pending.values()) {
                request.reject(error);
            }

            pending.clear();
        }

        worker.once("error", stopped);
        worker.once("exit", code => stopped(new Error(`ML diff worker exited with code ${code}`)));
        worker.on("message", (response: WorkerResponse) => {
            const request = pending.get(response.id);

            if (!request) {
                return;
            }

            pending.delete(response.id);

            if (!pending.size) {
                worker.unref();
            }

            if ("error" in response) {
                request.reject(new Error(response.error));
            } else {
                request.resolve(response.result);
            }
        });
        worker.unref();

        return worker;
    }

    return (reference, actual) => {
        if (pending.size >= MAX_PENDING) {
            return Promise.reject(new Error("ML diff worker queue is full"));
        }

        const worker = (current ??= start());
        const id = ++nextId;

        return new Promise<ComparisonResult>((resolve, reject) => {
            worker.postMessage({ id, reference, actual });
            worker.ref();
            pending.set(id, { resolve, reject });
        });
    };
}
