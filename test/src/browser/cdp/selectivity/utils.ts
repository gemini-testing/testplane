import sinon, { type SinonStub, type SinonStubbedInstance } from "sinon";
import proxyquire from "proxyquire";
import { createHash } from "node:crypto";
import { runInNewContext } from "node:vm";
import type { CDPRuntime } from "src/browser/cdp/domains/runtime";
import { NormalizedDependencies, TestDependenciesFileContents } from "src/browser/cdp/selectivity/types";

describe("CDP/Selectivity/Utils", () => {
    const sandbox = sinon.createSandbox();
    let utils: typeof import("src/browser/cdp/selectivity/utils");
    let fetchStub: SinonStub;
    let fsStub: { existsSync: SinonStub };
    let pathStub: { posix: { relative: SinonStub; resolve: SinonStub; join: SinonStub; sep: string } };
    let softFileURLToPathStub: SinonStub;
    let traceMapStub: SinonStub;
    let originalPositionForStub: SinonStub;
    let generatedPositionForStub: SinonStub;

    const GREATEST_LOWER_BOUND = 1;
    const LEAST_UPPER_BOUND = -1;

    beforeEach(() => {
        fetchStub = sandbox.stub(globalThis, "fetch").resolves({
            text: sandbox.stub().resolves("mocked response"),
            ok: true,
            status: 200,
            headers: new Headers(),
            redirected: false,
            statusText: "OK",
            type: "basic",
            url: "",
            clone: sandbox.stub(),
            body: null,
            bodyUsed: false,
            arrayBuffer: sandbox.stub(),
            blob: sandbox.stub(),
            formData: sandbox.stub(),
            json: sandbox.stub(),
        });
        fsStub = { existsSync: sandbox.stub().returns(true) };
        pathStub = {
            posix: {
                relative: sandbox.stub().returnsArg(1),
                resolve: sandbox.stub().returnsArg(0),
                join: sandbox.stub().callsFake((...args) => args.join("/")),
                sep: "/",
            },
        };
        softFileURLToPathStub = sandbox.stub().returnsArg(0);
        traceMapStub = sandbox.stub();
        originalPositionForStub = sandbox.stub();
        generatedPositionForStub = sandbox.stub();

        utils = proxyquire("src/browser/cdp/selectivity/utils", {
            fs: fsStub,
            path: pathStub,
            "@jridgewell/trace-mapping": {
                TraceMap: traceMapStub,
                originalPositionFor: originalPositionForStub,
                generatedPositionFor: generatedPositionForStub,
                GREATEST_LOWER_BOUND,
                LEAST_UPPER_BOUND,
            },
            "../../../utils/fs": {
                softFileURLToPath: softFileURLToPathStub,
            },
        });
    });

    afterEach(() => {
        sandbox.restore();
    });

    describe("fetchTextWithBrowserFallback", () => {
        let runtimeStub: SinonStubbedInstance<CDPRuntime>;
        const sessionId = "test-session-id";

        beforeEach(() => {
            runtimeStub = { evaluate: sandbox.stub() } as SinonStubbedInstance<CDPRuntime>;
        });

        it("should fetch embedded source maps directly", async () => {
            const dataUrl = "data:application/json;base64,eyJ2ZXJzaW9uIjozfQ==";
            fetchStub.resolves({ text: () => Promise.resolve("source map content") });

            const result = await utils.fetchTextWithBrowserFallback(dataUrl, runtimeStub, sessionId);

            assert.equal(result, "source map content");
            assert.calledOnceWith(fetchStub, dataUrl);
            assert.notCalled(runtimeStub.evaluate);
        });

        it("should try direct fetch first for non-embedded URLs", async () => {
            const url = "http://example.com/sourcemap.js.map";
            const response = new Response("source map content");
            const cancelSpy = sandbox.spy(response.body as ReadableStream, "cancel");
            fetchStub.resolves(response);

            const result = await utils.fetchTextWithBrowserFallback(url, runtimeStub, sessionId);

            assert.equal(result, "source map content");
            assert.calledOnceWith(fetchStub, url);
            assert.notCalled(cancelSpy);
            assert.notCalled(runtimeStub.evaluate);
        });

        it("should fallback to browser evaluation if direct fetch fails", async () => {
            const url = "http://example.com/sourcemap.js.map";
            fetchStub.rejects(new Error("Network error"));
            runtimeStub.evaluate.resolves({ result: { type: "string", value: "browser fetched content" } });

            const result = await utils.fetchTextWithBrowserFallback(url, runtimeStub, sessionId);

            assert.equal(result, "browser fetched content");
            assert.calledOnceWith(fetchStub, url);
            const expression = runtimeStub.evaluate.firstCall.args[1].expression;
            assert.include(expression, `fetch(${JSON.stringify(url)})`);
            assert.calledOnceWith(runtimeStub.evaluate, sessionId, {
                expression,
                awaitPromise: true,
                returnByValue: true,
            });
        });

        it("should fall back once when direct fetch returns an HTTP error with valid JSON", async () => {
            const url = "http://example.com/sourcemap.js.map";
            const sourceMap = '{"version":3,"sources":["a.js"],"names":[],"mappings":"AAAA"}';
            fetchStub.resolves(new Response(sourceMap, { status: 404 }));
            runtimeStub.evaluate.resolves({ result: { type: "string", value: "browser fetched content" } });

            const result = await utils.fetchTextWithBrowserFallback(url, runtimeStub, sessionId);

            assert.equal(result, "browser fetched content");
            assert.calledOnceWith(fetchStub, url);
            assert.calledOnce(runtimeStub.evaluate);
        });

        it("should cancel a rejected native Response body before browser fallback without reading it", async () => {
            const response = new Response("HTTP error body", { status: 500 });
            const cancelSpy = sandbox.spy(response.body as ReadableStream, "cancel");
            const textSpy = sandbox.spy(response, "text");
            fetchStub.resolves(response);
            runtimeStub.evaluate.resolves({ result: { type: "string", value: "browser fetched content" } });

            const result = await utils.fetchTextWithBrowserFallback(
                "http://example.com/app.js.map",
                runtimeStub,
                sessionId,
            );

            assert.equal(result, "browser fetched content");
            assert.calledOnce(cancelSpy);
            assert.callOrder(cancelSpy, runtimeStub.evaluate);
            assert.isTrue(response.bodyUsed);
            assert.notCalled(textSpy);
        });

        it("should await rejected-body cancellation before starting browser fallback", async () => {
            let finishCancel = (): void => {};
            const cancellation = new Promise<void>(resolve => {
                finishCancel = resolve;
            });
            const cancel = sandbox.stub().returns(cancellation);
            fetchStub.resolves({ ok: false, status: 500, body: { cancel } });
            runtimeStub.evaluate.resolves({ result: { type: "string", value: "browser fetched content" } });

            const pendingFetch = utils.fetchTextWithBrowserFallback(
                "http://example.com/app.js.map",
                runtimeStub,
                sessionId,
            );
            await Promise.resolve();

            assert.calledOnce(cancel);
            assert.notCalled(runtimeStub.evaluate);
            finishCancel();
            assert.equal(await pendingFetch, "browser fetched content");
            assert.calledOnce(runtimeStub.evaluate);
        });

        for (const browserSucceeds of [true, false]) {
            it(`should preserve browser ${
                browserSucceeds ? "success" : "failure"
            } when cancellation rejects`, async () => {
                const cancel = sandbox.stub().rejects(new Error("Cancellation failed"));
                const text = sandbox.stub();
                fetchStub.resolves({ ok: false, status: 500, body: { cancel }, text });
                if (browserSucceeds) {
                    runtimeStub.evaluate.resolves({ result: { type: "string", value: "browser fetched content" } });
                } else {
                    runtimeStub.evaluate.rejects(new Error("Browser unavailable"));
                }

                const result = utils.fetchTextWithBrowserFallback(
                    "http://example.com/app.js.map",
                    runtimeStub,
                    sessionId,
                );

                if (browserSucceeds) {
                    assert.equal(await result, "browser fetched content");
                } else {
                    await assert.isRejected(result, "Browser unavailable");
                }
                assert.calledOnce(cancel);
                assert.calledOnce(runtimeStub.evaluate);
                assert.notCalled(text);
            });
        }

        it("should fall back for an HTTP error without a response body", async () => {
            fetchStub.resolves(new Response(null, { status: 304 }));
            runtimeStub.evaluate.resolves({ result: { type: "string", value: "browser fetched content" } });

            const result = await utils.fetchTextWithBrowserFallback(
                "http://example.com/app.js.map",
                runtimeStub,
                sessionId,
            );

            assert.equal(result, "browser fetched content");
            assert.calledOnce(runtimeStub.evaluate);
        });

        it("should fall back when reading the direct response body fails", async () => {
            const url = "http://example.com/sourcemap.js.map";
            fetchStub.resolves({ ok: true, text: sandbox.stub().rejects(new Error("Body read failed")) });
            runtimeStub.evaluate.resolves({ result: { type: "string", value: "browser fetched content" } });

            const result = await utils.fetchTextWithBrowserFallback(url, runtimeStub, sessionId);

            assert.equal(result, "browser fetched content");
            assert.calledOnceWith(fetchStub, url);
            assert.calledOnce(runtimeStub.evaluate);
        });

        it("should make the browser fetch expression reject an HTTP error with a valid source map", async () => {
            const url = "http://example.com/sourcemap.js.map";
            const sourceMap = '{"version":3,"sources":["a.js"],"names":[],"mappings":"AAAA"}';
            const browserFetchStub = sandbox.stub().resolves(new Response(sourceMap, { status: 404 }));
            fetchStub.rejects(new Error("Network error"));
            runtimeStub.evaluate.callsFake(async (_sessionId, { expression }) => ({
                result: { type: "string", value: await runInNewContext(expression, { fetch: browserFetchStub }) },
            }));

            await assert.isRejected(utils.fetchTextWithBrowserFallback(url, runtimeStub, sessionId), "HTTP 404");

            assert.calledOnceWith(fetchStub, url);
            assert.calledOnce(runtimeStub.evaluate);
            assert.calledOnceWith(browserFetchStub, url);
        });

        [
            { name: "quotes and backslashes", url: 'http://example.com/sourcemap.js.map?path=\\nested&name="quoted"' },
            { name: "a trailing backslash", url: "http://example.com/sourcemap.js.map?path=folder\\" },
            {
                name: "literal control characters",
                url: "http://example.com/sourcemap.js.map?line=first\nsecond&tab=\tvalue",
            },
        ].forEach(({ name, url }) => {
            it(`should preserve ${name} in the URL passed to browser fetch`, async () => {
                const browserFetchStub = sandbox.stub().resolves(new Response("browser fetched content"));
                fetchStub.rejects(new Error("Network error"));
                runtimeStub.evaluate.callsFake(async (_sessionId, { expression }) => ({
                    result: { type: "string", value: await runInNewContext(expression, { fetch: browserFetchStub }) },
                }));

                const result = await utils.fetchTextWithBrowserFallback(url, runtimeStub, sessionId);

                assert.equal(result, "browser fetched content");
                assert.calledOnceWith(fetchStub, url);
                assert.calledOnce(runtimeStub.evaluate);
                assert.calledOnceWith(browserFetchStub, url);
                assert.include(runtimeStub.evaluate.firstCall.args[1].expression, `fetch(${JSON.stringify(url)})`);
            });
        });

        it("should reject Runtime.evaluate exceptionDetails instead of returning undefined", async () => {
            const url = "http://example.com/sourcemap.js.map";
            fetchStub.rejects(new Error("Network error"));
            runtimeStub.evaluate.resolves({
                result: { type: "object", subtype: "error", value: undefined },
                exceptionDetails: { text: "Uncaught (in promise) TypeError: Failed to fetch" },
            });

            await assert.isRejected(utils.fetchTextWithBrowserFallback(url, runtimeStub, sessionId), "Failed to fetch");

            assert.calledOnceWith(fetchStub, url);
            assert.calledOnce(runtimeStub.evaluate);
        });

        it("should reject Runtime.evaluate exceptionDetails even when the result value is a string", async () => {
            const url = "http://example.com/sourcemap.js.map";
            fetchStub.rejects(new Error("Network error"));
            runtimeStub.evaluate.resolves({
                result: { type: "string", value: "fetch error" },
                exceptionDetails: { text: "Uncaught (in promise) fetch error" },
            });

            await assert.isRejected(utils.fetchTextWithBrowserFallback(url, runtimeStub, sessionId), "fetch error");

            assert.calledOnce(runtimeStub.evaluate);
        });

        [
            { name: "undefined", result: { type: "undefined" as const, value: undefined } },
            { name: "null", result: { type: "object" as const, value: null } },
            { name: "object", result: { type: "object" as const, value: { version: 3 } } },
            { name: "number", result: { type: "number" as const, value: 42 } },
        ].forEach(({ name, result }) => {
            it(`should reject a non-string browser result (${name})`, async () => {
                const url = "http://example.com/sourcemap.js.map";
                fetchStub.rejects(new Error("Network error"));
                runtimeStub.evaluate.resolves({ result });

                await assert.isRejected(
                    utils.fetchTextWithBrowserFallback(url, runtimeStub, sessionId),
                    "expected text",
                );

                assert.calledOnceWith(fetchStub, url);
                assert.calledOnce(runtimeStub.evaluate);
            });
        });

        it("should preserve an empty successful direct response", async () => {
            const url = "http://example.com/empty.js";
            fetchStub.resolves(new Response(""));

            const result = await utils.fetchTextWithBrowserFallback(url, runtimeStub, sessionId);

            assert.equal(result, "");
            assert.calledOnceWith(fetchStub, url);
            assert.notCalled(runtimeStub.evaluate);
        });

        it("should preserve an empty successful browser response", async () => {
            const url = "http://example.com/empty.js";
            fetchStub.rejects(new Error("Network error"));
            runtimeStub.evaluate.resolves({ result: { type: "string", value: "" } });

            const result = await utils.fetchTextWithBrowserFallback(url, runtimeStub, sessionId);

            assert.equal(result, "");
            assert.calledOnceWith(fetchStub, url);
            assert.calledOnce(runtimeStub.evaluate);
        });

        it("should throw error if both fetch methods fail", async () => {
            const url = "http://example.com/sourcemap.js.map";
            const browserError = new Error("Browser fetch failed");
            fetchStub.rejects(new Error("Network error"));
            runtimeStub.evaluate.rejects(browserError);

            await assert.isRejected(
                utils.fetchTextWithBrowserFallback(url, runtimeStub, sessionId),
                "Browser fetch failed",
            );
        });

        it("should return error if embedded source map fetch fails", async () => {
            const dataUrl = "data:application/json;base64,invalid";
            const fetchError = new Error("Invalid data URL");
            fetchStub.rejects(fetchError);

            await assert.isRejected(
                utils.fetchTextWithBrowserFallback(dataUrl, runtimeStub, sessionId),
                "Invalid data URL",
            );
        });
    });

    describe("patchSourceMapSources", () => {
        it("should patch webpack protocol sources", () => {
            const sourceMap = {
                version: 3 as const,
                sources: ["webpack://src/app.js", "webpack://src/utils.js", "regular/file.js"],
                sourceRoot: "",
                names: [],
                mappings: "",
                file: "bundle.js",
            };

            const result = utils.patchSourceMapSources(sourceMap, "/custom/root");

            assert.deepEqual(result.sources, ["src/app.js", "src/utils.js", "regular/file.js"]);
            assert.equal(result.sourceRoot, "/custom/root");
        });

        it("should use existing sourceRoot if no custom sourceRoot provided", () => {
            const sourceMap = {
                version: 3 as const,
                sources: ["webpack:///src/app.js"],
                sourceRoot: "/existing/root",
                names: [],
                mappings: "",
                file: "bundle.js",
            };

            const result = utils.patchSourceMapSources(sourceMap);

            assert.equal(result.sourceRoot, "/existing/root");
        });

        it("should handle sources without webpack protocol", () => {
            const sourceMap = {
                version: 3 as const,
                sources: ["src/app.js", "lib/utils.js"],
                sourceRoot: "",
                names: [],
                mappings: "",
                file: "bundle.js",
            };

            const result = utils.patchSourceMapSources(sourceMap, "/root");

            assert.deepEqual(result.sources, ["src/app.js", "lib/utils.js"]);
        });
    });

    describe("extractSourceFilesDeps", () => {
        // Boundary list of the generated bundle:
        //   segment 0: [10, 100)  -> a.js
        //   segment 1: [100, 200) -> "" (bundler glue, no source)
        //   segment 2: [200, 300) -> b.js
        //   segment 3: [300, +inf) -> c.js
        const parsedMaps = {
            offset: [10, 100, 200, 300],
            filename: ["a.js", "", "b.js", "c.js"],
        };

        const mkCoverages = (
            functions: Array<{ startOffset: number; endOffset: number; count?: number }>,
        ): Array<{
            scriptId: string;
            url: string;
            functions: Array<{
                functionName: string;
                ranges: Array<{ startOffset: number; endOffset: number; count: number }>;
                isBlockCoverage: boolean;
            }>;
        }> => [
            {
                scriptId: "1",
                url: "http://example.com/bundle.js",
                functions: functions.map((fn, idx) => ({
                    functionName: `fn${idx}`,
                    ranges: [{ startOffset: fn.startOffset, endOffset: fn.endOffset, count: fn.count ?? 1 }],
                    isBlockCoverage: false,
                })),
            },
        ];

        it("should return empty set when there are no parsed segments", () => {
            const result = utils.extractSourceFilesDeps(
                { offset: [], filename: [] },
                mkCoverages([{ startOffset: 0, endOffset: 50 }]),
            );

            assert.equal(result.size, 0);
        });

        it("should return empty set for empty coverages array", () => {
            const result = utils.extractSourceFilesDeps(parsedMaps, []);

            assert.equal(result.size, 0);
        });

        it("should attribute a single-file wrapper to its source file", () => {
            const result = utils.extractSourceFilesDeps(
                parsedMaps,
                mkCoverages([{ startOffset: 210, endOffset: 290 }]),
            );

            assert.equal(result.size, 1);
            assert.isTrue(result.has("b.js"));
        });

        it("should collect every source file a function range intersects", () => {
            // [50, 250) spans a.js, the glue segment and b.js
            const result = utils.extractSourceFilesDeps(parsedMaps, mkCoverages([{ startOffset: 50, endOffset: 250 }]));

            assert.equal(result.size, 2);
            assert.isTrue(result.has("a.js"));
            assert.isTrue(result.has("b.js"));
        });

        it("should ignore a full-span wrapper with more than two unique source files", () => {
            const result = utils.extractSourceFilesDeps(parsedMaps, mkCoverages([{ startOffset: 0, endOffset: 400 }]));

            assert.equal(result.size, 0);
        });

        it("should retain only mapped SVGs inside the executed wrapper, respecting the source filter", () => {
            const maps = {
                offset: [0, 10, 20, 30, 40],
                filename: ["app.js", "icon.svg", "excluded.svg", "render.js", "outside.svg"],
            };
            const result = utils.extractSourceFilesDeps(
                maps,
                mkCoverages([{ startOffset: 0, endOffset: 40 }]),
                file => file !== "excluded.svg",
            );

            assert.sameMembers([...result], ["icon.svg"]);
        });

        it("should not retain an SVG from an unexecuted wrapper", () => {
            const maps = { offset: [0, 10, 20], filename: ["icon.svg", "render.js", "app.js"] };
            const result = utils.extractSourceFilesDeps(
                maps,
                mkCoverages([{ startOffset: 0, endOffset: 30, count: 0 }]),
            );

            assert.isEmpty([...result]);
        });

        it("should still collect called modules after ignoring their full-span wrapper", () => {
            const result = utils.extractSourceFilesDeps(
                parsedMaps,
                mkCoverages([
                    { startOffset: 0, endOffset: 400 },
                    { startOffset: 30, endOffset: 90 },
                    { startOffset: 210, endOffset: 290 },
                ]),
            );

            assert.sameMembers([...result], ["a.js", "b.js"]);
        });

        it("should count repeated source names once when deciding whether to ignore a wrapper", () => {
            const maps = { offset: [10, 20, 30, 40, 50], filename: ["a.js", "b.js", "a.js", "b.js", "a.js"] };

            const result = utils.extractSourceFilesDeps(maps, mkCoverages([{ startOffset: 0, endOffset: 60 }]));

            assert.sameMembers([...result], ["a.js", "b.js"]);
        });

        it("should ignore a wrapper when interleaved segments contain a third unique file", () => {
            const maps = { offset: [10, 20, 30, 40, 50], filename: ["a.js", "b.js", "a.js", "c.js", "a.js"] };

            const result = utils.extractSourceFilesDeps(maps, mkCoverages([{ startOffset: 0, endOffset: 60 }]));

            assert.equal(result.size, 0);
        });

        it("should not apply the full-span heuristic to a partial function with three originals", () => {
            const maps = { offset: [0, 10, 20, 30, 40], filename: ["a.js", "b.js", "c.js", "d.js", "e.js"] };

            const result = utils.extractSourceFilesDeps(maps, mkCoverages([{ startOffset: 10, endOffset: 35 }]));

            assert.sameMembers([...result], ["b.js", "c.js", "d.js"]);
        });

        it("should ignore a three-original IIFE but keep its separately called function", () => {
            // Reduced from esbuild plain IIFE precise coverage with detailed:false.
            // The wrapper heuristic intentionally trades top-level-only originals for narrower dependencies.
            const maps = { offset: [479, 610, 916], filename: ["src/shared.js", "src/lazy.js", "src/alpha.js"] };
            const coverages = mkCoverages([
                { startOffset: 0, endOffset: 1668 },
                { startOffset: 1, endOffset: 1629 },
                { startOffset: 530, endOffset: 585 },
                { startOffset: 678, endOffset: 694, count: 0 },
                { startOffset: 703, endOffset: 815, count: 0 },
                { startOffset: 846, endOffset: 890, count: 0 },
                { startOffset: 1189, endOffset: 1625, count: 0 },
            ]);

            const result = utils.extractSourceFilesDeps(maps, coverages);

            // More than two unique originals suppresses both wrappers; only the shared function is called.
            assert.sameMembers([...result], ["src/shared.js"]);
        });

        it("should retain interleaved originals in an esbuild React IIFE", () => {
            // Reduced from esbuild React IIFE precise coverage with detailed:false.
            // beta.jsx has a called function, but shared.jsx only has top-level code.
            const maps = {
                offset: [1226132, 1226255, 1226304],
                filename: ["src/beta.jsx", "src/shared.jsx", "src/beta.jsx"],
            };
            const coverages = mkCoverages([
                { startOffset: 0, endOffset: 1227936 },
                { startOffset: 1, endOffset: 1226664 },
                { startOffset: 1226306, endOffset: 1226526 },
            ]);

            const result = utils.extractSourceFilesDeps(maps, coverages);

            assert.sameMembers([...result], ["src/beta.jsx", "src/shared.jsx"]);
        });

        it("should keep the file of a full-span function in a single-file bundle", () => {
            const oneFileMaps = { offset: [10], filename: ["a.js"] };

            const result = utils.extractSourceFilesDeps(oneFileMaps, mkCoverages([{ startOffset: 0, endOffset: 50 }]));

            assert.equal(result.size, 1);
            assert.isTrue(result.has("a.js"));
        });

        it("should keep files of a full-span function without treating glue as a dependency", () => {
            const twoFileMaps = { offset: [10, 100, 200], filename: ["a.js", "", "b.js"] };

            const result = utils.extractSourceFilesDeps(twoFileMaps, mkCoverages([{ startOffset: 0, endOffset: 250 }]));

            assert.equal(result.size, 2);
            assert.isTrue(result.has("a.js"));
            assert.isTrue(result.has("b.js"));
        });

        it("should skip functions that were not executed (count === 0)", () => {
            const result = utils.extractSourceFilesDeps(
                parsedMaps,
                mkCoverages([{ startOffset: 210, endOffset: 290, count: 0 }]),
            );

            assert.equal(result.size, 0);
        });

        it("should collect an executed nested function even when its enclosing function has count:0", () => {
            const result = utils.extractSourceFilesDeps(
                parsedMaps,
                mkCoverages([
                    { startOffset: 0, endOffset: 400, count: 0 },
                    { startOffset: 210, endOffset: 290 },
                ]),
            );

            assert.sameMembers([...result], ["b.js"]);
        });

        it("should conservatively retain sources in nested zero-count blocks of a two-original function", () => {
            const maps = { offset: [10, 100, 200, 300], filename: ["a.js", "", "b.js", "a.js"] };
            const coverages = mkCoverages([{ startOffset: 0, endOffset: 400 }]);
            const functionCoverage = coverages[0].functions[0];
            functionCoverage.isBlockCoverage = true;
            functionCoverage.ranges.push({ startOffset: 200, endOffset: 300, count: 0 });

            const result = utils.extractSourceFilesDeps(maps, coverages);

            // This collector uses function granularity even if given block coverage.
            assert.sameMembers([...result], ["a.js", "b.js"]);
        });

        it("should skip functions without ranges", () => {
            const coverages = [
                {
                    scriptId: "1",
                    url: "http://example.com/bundle.js",
                    functions: [{ functionName: "fn", ranges: [], isBlockCoverage: false }],
                },
            ];

            const result = utils.extractSourceFilesDeps(parsedMaps, coverages);

            assert.equal(result.size, 0);
        });

        it("should not attribute glue-only ranges to any file", () => {
            // [120, 180) lies entirely within the glue segment [100, 200)
            const result = utils.extractSourceFilesDeps(
                parsedMaps,
                mkCoverages([{ startOffset: 120, endOffset: 180 }]),
            );

            assert.equal(result.size, 0);
        });

        it("should filter sources by filter function, if provided", () => {
            const filterFn = (file: string): boolean => file === "a.js";

            const result = utils.extractSourceFilesDeps(
                parsedMaps,
                mkCoverages([{ startOffset: 50, endOffset: 250 }]),
                filterFn,
            );

            assert.equal(result.size, 1);
            assert.isTrue(result.has("a.js"));
        });

        it("should filter sources of a retained full-span wrapper", () => {
            const maps = { offset: [10, 100, 200], filename: ["a.js", "b.js", "a.js"] };
            const result = utils.extractSourceFilesDeps(
                maps,
                mkCoverages([{ startOffset: 0, endOffset: 400 }]),
                file => file === "b.js",
            );

            assert.sameMembers([...result], ["b.js"]);
        });

        it("should count unique originals before applying the optional source filter", () => {
            const result = utils.extractSourceFilesDeps(
                parsedMaps,
                mkCoverages([{ startOffset: 0, endOffset: 400 }]),
                file => file === "b.js",
            );

            assert.equal(result.size, 0);
        });
    });

    describe("parseSourceMapRanges", () => {
        let getCachedSelectivityFileStub: SinonStub;
        let setCachedSelectivityFileStub: SinonStub;
        let utilsReal: typeof import("src/browser/cdp/selectivity/utils");

        // Builds a source map JSON string with already-decoded mappings (TraceMap accepts both
        // encoded VLQ strings and decoded segment arrays), so we avoid hand-writing VLQ.
        const mkSourceMaps = (sources: string[], mappings: number[][][]): string =>
            JSON.stringify({
                version: 3,
                file: "bundle.js",
                names: [],
                sourceRoot: "",
                sources,
                mappings,
            });

        beforeEach(() => {
            const cache = new Map<string, string>();
            getCachedSelectivityFileStub = sandbox
                .stub()
                .callsFake(async (_type: string, key: string): Promise<string | null> => cache.get(key) ?? null);
            setCachedSelectivityFileStub = sandbox
                .stub()
                .callsFake(async (_type: string, key: string, value: string): Promise<void> => {
                    cache.set(key, value);
                });

            // Use the real "@jridgewell/trace-mapping" here (no override) so eachMapping actually walks segments
            utilsReal = proxyquire("src/browser/cdp/selectivity/utils", {
                fs: fsStub,
                path: pathStub,
                "../../../utils/fs": {
                    softFileURLToPath: softFileURLToPathStub,
                },
                "./fs-cache": {
                    CacheType: { SourceMapParseResult: "source-map-parse-result" },
                    getCachedSelectivityFile: getCachedSelectivityFileStub,
                    setCachedSelectivityFile: setCachedSelectivityFileStub,
                },
            });
        });

        it("should return the cached result without parsing when present", async () => {
            const cached = { offset: [1, 2], filename: ["x.js", "y.js"] };
            getCachedSelectivityFileStub.resolves(JSON.stringify(cached));

            const result = await utilsReal.parseSourceMapRanges("ignored source", "not even valid json", "");

            assert.deepEqual(result, cached);
            assert.notCalled(setCachedSelectivityFileStub);
        });

        it("should strip the query only from SVG originals in a JS source map", async () => {
            const sources = ["webpack://icons/icon.svg?raw", "app.js?loader", "virtual?file=icon.svg?raw"];
            const sourceMap = mkSourceMaps(
                sources,
                sources.map((_, i) => [[0, i, 0, 0]]),
            );

            const { filename } = await utilsReal.parseSourceMapRanges("a\nb\nc", sourceMap, "");

            assert.deepEqual(filename, ["icons/icon.svg", "app.js?loader", "virtual?file=icon.svg?raw"]);
        });

        it("should build sorted segment boundaries, coalescing consecutive same-source mappings", async () => {
            const source = "AAA\nBBB\nCCC\nDDD";
            const sourceMaps = mkSourceMaps(
                ["a.js", "b.js"],
                [
                    [[0, 0, 0, 0]], // genLine 1 -> a.js
                    [[0, 0, 1, 0]], // genLine 2 -> a.js (coalesced, no new boundary)
                    [[0, 1, 0, 0]], // genLine 3 -> b.js
                    [[0, 1, 1, 0]], // genLine 4 -> b.js (coalesced)
                ],
            );

            const result = await utilsReal.parseSourceMapRanges(source, sourceMaps, "");

            assert.deepEqual(result, { offset: [0, 8], filename: ["a.js", "b.js"] });
            const cacheKey = getCachedSelectivityFileStub.firstCall.args[1];
            assert.match(cacheKey, /^source-map-ranges:v3:[a-f0-9]{64}$/);
            assert.calledWith(getCachedSelectivityFileStub, "source-map-parse-result", cacheKey);
            assert.calledWith(setCachedSelectivityFileStub, "source-map-parse-result", cacheKey, sinon.match.string);
        });

        it("should hash large inputs without serializing them on cache hits", async () => {
            const source = '"\\\n'.repeat(256 * 1024);
            const sourceMaps = mkSourceMaps(["large.js"], [[[0, 0, 0, 0]]]);
            const cached = { offset: [0], filename: ["large.js"] };
            getCachedSelectivityFileStub.resolves(JSON.stringify(cached));
            const stringifySpy = sandbox.spy(JSON, "stringify");
            const updateSpy = sandbox.spy(Object.getPrototypeOf(createHash("sha256")), "update");

            const result = await utilsReal.parseSourceMapRanges(source, sourceMaps, "/large");

            assert.deepEqual(result, cached);
            assert.notCalled(stringifySpy);
            assert.match(getCachedSelectivityFileStub.firstCall.args[1], /^source-map-ranges:v3:[a-f0-9]{64}$/);
            const inputUpdates = updateSpy.getCalls().filter(call => call.args[1] === "utf16le");
            assert.isAbove(inputUpdates.length, 3);
            assert.isTrue(inputUpdates.every(call => call.args[0].length <= 64 * 1024));
        });

        it("should not reuse legacy raw-map or JSON tuple cache entries", async () => {
            const source = "x\ny";
            const sourceMaps = mkSourceMaps(["a.js", "b.js"], [[[0, 0, 0, 0]], [[0, 1, 0, 0]]]);
            const legacyKeys = [sourceMaps, JSON.stringify([source, sourceMaps, "/new"])];
            getCachedSelectivityFileStub.callsFake(async (_type: string, key: string): Promise<string | null> =>
                legacyKeys.includes(key) ? '{"offset":[999],"filename":["stale.js"]}' : null,
            );

            const result = await utilsReal.parseSourceMapRanges(source, sourceMaps, "/new");

            assert.deepEqual(result, { offset: [0, 2], filename: ["/new/a.js", "/new/b.js"] });
            assert.calledOnce(setCachedSelectivityFileStub);
        });

        it("should frame input boundaries even when concatenated inputs are identical", async () => {
            getCachedSelectivityFileStub.resolves('{"offset":[],"filename":[]}');
            const inputs = [
                ["ab", "c", ""],
                ["a", "bc", ""],
                ["a", "b", "c"],
                ["", "a", "bc"],
            ];

            for (const [source, sourceMaps, sourceRoot] of inputs) {
                await utilsReal.parseSourceMapRanges(source, sourceMaps, sourceRoot);
            }

            const keys = getCachedSelectivityFileStub.getCalls().map(call => call.args[1]);
            assert.equal(new Set(keys).size, inputs.length);
        });

        it("should distinguish absent, null and empty sourceRoot values by type", async () => {
            getCachedSelectivityFileStub.resolves('{"offset":[],"filename":[]}');

            for (const sourceRoot of [undefined, null, ""]) {
                await utilsReal.parseSourceMapRanges("x", "map", sourceRoot as unknown as string);
            }

            const keys = getCachedSelectivityFileStub.getCalls().map(call => call.args[1]);
            assert.equal(new Set(keys).size, 3);
        });

        it("should preserve raw UTF-16 code units instead of replacing lone surrogates", async () => {
            getCachedSelectivityFileStub.resolves('{"offset":[],"filename":[]}');

            for (const source of ["\ud800", "\ud801", "\ufffd", "\u010a", "\n"]) {
                await utilsReal.parseSourceMapRanges(source, "map", "");
            }

            const keys = getCachedSelectivityFileStub.getCalls().map(call => call.args[1]);
            assert.equal(new Set(keys).size, 5);
        });

        it("should hash surrogate pairs across chunk boundaries like contiguous UTF-16 input", async () => {
            const source = "x".repeat(64 * 1024 - 1) + "\ud83d\ude00\ud800";
            const sourceMaps = mkSourceMaps(["unicode.js"], [[[0, 0, 0, 0]]]);
            const sourceRoot = "/\ud801/\ufffd";
            const hash = createHash("sha256").update("source-map-ranges:v3:");
            for (const input of [source, sourceMaps, sourceRoot]) {
                hash.update(`string:${input.length}:`).update(input, "utf16le");
            }
            const expectedKey = `source-map-ranges:v3:${hash.digest("hex")}`;
            getCachedSelectivityFileStub.resolves('{"offset":[],"filename":[]}');

            await utilsReal.parseSourceMapRanges(source, sourceMaps, sourceRoot);
            await utilsReal.parseSourceMapRanges(source, sourceMaps, sourceRoot);

            assert.alwaysCalledWith(getCachedSelectivityFileStub, "source-map-parse-result", expectedKey);
        });

        it("should not reuse cached offsets for a different generated source", async () => {
            const sourceMaps = mkSourceMaps(["a.js", "b.js"], [[[0, 0, 0, 0]], [[0, 1, 0, 0]]]);

            const shortSource = await utilsReal.parseSourceMapRanges("x\ny", sourceMaps, "");
            const longSource = await utilsReal.parseSourceMapRanges("longer-line\ny", sourceMaps, "");

            assert.deepEqual(shortSource, { offset: [0, 2], filename: ["a.js", "b.js"] });
            assert.deepEqual(longSource, { offset: [0, 12], filename: ["a.js", "b.js"] });
            assert.calledTwice(setCachedSelectivityFileStub);
        });

        it("should not reuse cached filenames for a different sourceRoot override", async () => {
            const sourceMaps = mkSourceMaps(["a.js", "b.js"], [[[0, 0, 0, 0]], [[0, 1, 0, 0]]]);

            const firstRoot = await utilsReal.parseSourceMapRanges("x\ny", sourceMaps, "/first");
            const secondRoot = await utilsReal.parseSourceMapRanges("x\ny", sourceMaps, "/second");

            assert.deepEqual(firstRoot, { offset: [0, 2], filename: ["/first/a.js", "/first/b.js"] });
            assert.deepEqual(secondRoot, { offset: [0, 2], filename: ["/second/a.js", "/second/b.js"] });
            assert.calledTwice(setCachedSelectivityFileStub);
        });

        it("should not reuse cached results for different source maps", async () => {
            const firstMaps = mkSourceMaps(["a.js", "b.js"], [[[0, 0, 0, 0]], [[0, 1, 0, 0]]]);
            const secondMaps = mkSourceMaps(["c.js", "d.js"], [[[0, 0, 0, 0]], [[0, 1, 0, 0]]]);

            const firstResult = await utilsReal.parseSourceMapRanges("x\ny", firstMaps, "");
            const secondResult = await utilsReal.parseSourceMapRanges("x\ny", secondMaps, "");

            assert.deepEqual(firstResult, { offset: [0, 2], filename: ["a.js", "b.js"] });
            assert.deepEqual(secondResult, { offset: [0, 2], filename: ["c.js", "d.js"] });
            assert.calledTwice(setCachedSelectivityFileStub);
        });

        it("should reuse cached results when source, source maps and sourceRoot are identical", async () => {
            const sourceMaps = mkSourceMaps(["a.js", "b.js"], [[[0, 0, 0, 0]], [[0, 1, 0, 0]]]);

            const firstResult = await utilsReal.parseSourceMapRanges("x\ny", sourceMaps, "/same");
            const cachedResult = await utilsReal.parseSourceMapRanges("x\ny", sourceMaps, "/same");

            assert.deepEqual(cachedResult, firstResult);
            assert.calledTwice(getCachedSelectivityFileStub);
            assert.calledOnce(setCachedSelectivityFileStub);
        });

        it("should record glue boundaries for generated-only mappings (no source)", async () => {
            const source = "AAA\nBBB\nCCC";
            const sourceMaps = mkSourceMaps(
                ["a.js", "b.js"],
                [
                    [[0, 0, 0, 0]], // genLine 1 -> a.js
                    [[0]], // genLine 2 -> generated only -> glue ("")
                    [[0, 1, 0, 0]], // genLine 3 -> b.js
                ],
            );

            const result = await utilsReal.parseSourceMapRanges(source, sourceMaps, "");

            assert.deepEqual(result, { offset: [0, 4, 8], filename: ["a.js", "", "b.js"] });
        });

        it("should skip mappings whose generated line is out of the source's range", async () => {
            // source has a single line, but the map references a second generated line
            const source = "AAA";
            const sourceMaps = mkSourceMaps(
                ["a.js", "b.js"],
                [
                    [[0, 0, 0, 0]], // genLine 1 -> a.js
                    [[0, 1, 0, 0]], // genLine 2 -> out of range -> skipped
                ],
            );

            const result = await utilsReal.parseSourceMapRanges(source, sourceMaps, "");

            assert.deepEqual(result, { offset: [0], filename: ["a.js"] });
        });
    });

    describe("hasProtocol", () => {
        it("should return true for URLs with protocol", () => {
            assert.isTrue(utils.hasProtocol("http://example.com"));
            assert.isTrue(utils.hasProtocol("https://example.com"));
            assert.isTrue(utils.hasProtocol("file:///path/to/file"));
            assert.isTrue(utils.hasProtocol("webpack://module"));
        });

        it("should return false for paths without protocol", () => {
            assert.isFalse(utils.hasProtocol("src/app.js"));
            assert.isFalse(utils.hasProtocol("/absolute/path"));
            assert.isFalse(utils.hasProtocol("relative/path"));
        });

        it("should return false for invalid URLs", () => {
            assert.isFalse(utils.hasProtocol("not-a-url:/"));
            assert.isFalse(utils.hasProtocol("://invalid"));
        });
    });

    describe("transformSourceDependencies", () => {
        beforeEach(() => {
            pathStub.posix.relative.callsFake((from, to) => to.replace(from + "/", ""));
            pathStub.posix.resolve.callsFake(path => path || "/current/dir");
        });

        it("should classify dependencies into css, js, and modules", () => {
            const cssDeps = new Set(["src/styles.css", "../node_modules/lib/style.css"]);
            const jsDeps = new Set(["src/app.js", "node_modules/react/index.js"]);

            fsStub.existsSync.returns(true);

            const result = utils.transformSourceDependencies({ css: cssDeps, js: jsDeps, png: null }, null, "browser");

            assert.deepEqual(result.css, ["src/styles.css"]);
            assert.deepEqual(result.js, ["src/app.js"]);
            assert.deepEqual(result.modules, ["../node_modules/lib", "node_modules/react"]);
        });

        it("should handle scoped packages", () => {
            const cssDeps = new Set<string>();
            const jsDeps = new Set(["node_modules/@scope/package/index.js"]);

            fsStub.existsSync.returns(true);

            const result = utils.transformSourceDependencies({ css: cssDeps, js: jsDeps, png: null }, null, "browser");

            assert.deepEqual(result.modules, ["node_modules/@scope/package"]);
        });

        it("should throw error if dependency file doesn't exist", () => {
            const cssDeps = new Set(["src/missing.css"]);
            const jsDeps = new Set<string>([]);

            fsStub.existsSync.returns(false);

            assert.throws(() => {
                utils.transformSourceDependencies({ css: cssDeps, js: jsDeps, png: null }, null, "browser");
            }, /Selectivity: Couldn't find/);
        });

        it("should warn once across tests about unresolved SVG originals and keep the other JS dependencies", () => {
            const warn = sandbox.stub(console, "warn");
            fsStub.existsSync.returns(false);
            fsStub.existsSync.withArgs("icons/found.svg").returns(true);
            fsStub.existsSync.withArgs("src/app.js").returns(true);

            for (const missing of ["missing.svg", "icons/another.svg", "https://example.com/remote.svg"]) {
                const js = new Set([missing, "src/app.js", "icons/found.svg"]);
                const result = utils.transformSourceDependencies({ css: null, js, png: null }, null, "browser");

                assert.deepEqual(result.js, ["icons/found.svg", "src/app.js"]);
            }

            assert.calledOnce(warn);
            assert.include(warn.firstCall.args.join(" "), "missing.svg");
        });

        it("should still throw for a missing JS original after an unresolved SVG", () => {
            sandbox.stub(console, "warn");
            fsStub.existsSync.returns(false);
            const js = new Set(["missing.svg", "missing.js"]);

            assert.throws(
                () => utils.transformSourceDependencies({ css: null, js, png: null }, null, "browser"),
                /Selectivity: Couldn't find "missing\.js"/,
            );
        });

        it("should propagate a mapper failure for an existing SVG without warning", () => {
            const warn = sandbox.stub(console, "warn");
            const error = new Error("SVG mapper failed");
            const mapper = sandbox.stub().throws(error);
            const js = new Set(["icons/found.svg"]);
            fsStub.existsSync.returns(true);

            assert.throws(
                () => utils.transformSourceDependencies({ css: null, js, png: null }, mapper, "browser"),
                error,
            );
            assert.notCalled(warn);
        });

        it("should decode URI components", () => {
            const cssDeps = new Set(["src/file%20with%20spaces.css"]);
            const jsDeps = new Set<string>();

            softFileURLToPathStub.returns("src/file with spaces.css");
            pathStub.posix.relative.returns("src/file with spaces.css");
            fsStub.existsSync.returns(true);

            const result = utils.transformSourceDependencies({ css: cssDeps, js: jsDeps, png: null }, null, "browser");

            assert.calledWith(softFileURLToPathStub, "src/file%20with%20spaces.css");
            assert.deepEqual(result.css, ["src/file with spaces.css"]);
        });

        it("should map dependencies using passed function", () => {
            const mapFn = ({
                relativePath,
            }: {
                scope: string;
                reason: string;
                relativePath: string;
            }): string | void => {
                if (relativePath === "ignore") {
                    return;
                }

                if (relativePath === "../foo") {
                    return "../bar";
                }
            };

            const cssDeps = new Set<string>();
            const jsDeps = new Set<string>(["ignore", "../foo"]);

            fsStub.existsSync.returns(true);

            const result = utils.transformSourceDependencies({ css: cssDeps, js: jsDeps, png: null }, mapFn, "browser");

            assert.deepEqual(result.js, ["../bar"]);
        });

        it("should classify png dependencies", () => {
            const pngDeps = new Set(["screenshots/ref1.png", "screenshots/ref2.png"]);

            fsStub.existsSync.returns(true);

            const result = utils.transformSourceDependencies({ css: null, js: null, png: pngDeps }, null, "testplane");

            assert.deepEqual(result.png, ["screenshots/ref1.png", "screenshots/ref2.png"]);
        });

        it("should use original path when mapDependencyPathFn returns true", () => {
            const mapFn = sinon.stub().returns(true);

            const cssDeps = new Set<string>();
            const jsDeps = new Set<string>(["src/app.js"]);

            fsStub.existsSync.returns(true);

            const result = utils.transformSourceDependencies({ css: cssDeps, js: jsDeps, png: null }, mapFn, "browser");

            assert.calledOnce(mapFn);
            assert.deepEqual(result.js, ["src/app.js"]);
        });

        it("should filter out dependencies when mapDependencyPathFn returns false", () => {
            const mapFn = sinon.stub().returns(false);

            const cssDeps = new Set(["src/styles.css"]);
            const jsDeps = new Set(["src/app.js"]);

            fsStub.existsSync.returns(true);

            const result = utils.transformSourceDependencies({ css: cssDeps, js: jsDeps, png: null }, mapFn, "browser");

            assert.deepEqual(result.css, []);
            assert.deepEqual(result.js, []);
        });

        it("should pass scope to mapDependencyPathFn for each dependency", () => {
            const mapFn = sinon.stub().returns(true);
            const jsDeps = new Set(["src/app.js"]);

            fsStub.existsSync.returns(true);

            utils.transformSourceDependencies({ css: null, js: jsDeps, png: null }, mapFn, "testplane");

            assert.calledOnce(mapFn);
            assert.calledWith(mapFn, sinon.match({ scope: "testplane" }));
        });

        it("should pass 'browser-css-import' reason for CSS dependencies", () => {
            const mapFn = sinon.stub().returns(true);
            const cssDeps = new Set(["src/styles.css"]);

            fsStub.existsSync.returns(true);

            utils.transformSourceDependencies({ css: cssDeps, js: null, png: null }, mapFn, "browser");

            assert.calledOnce(mapFn);
            assert.calledWith(mapFn, sinon.match({ reason: "browser-css-import" }));
        });

        it("should pass 'browser-js-coverage' reason for JS dependencies with browser scope", () => {
            const mapFn = sinon.stub().returns(true);
            const jsDeps = new Set(["src/app.js"]);

            fsStub.existsSync.returns(true);

            utils.transformSourceDependencies({ css: null, js: jsDeps, png: null }, mapFn, "browser");

            assert.calledOnce(mapFn);
            assert.calledWith(mapFn, sinon.match({ reason: "browser-js-coverage" }));
        });

        it("should pass 'testplane-js-import' reason for JS dependencies with testplane scope", () => {
            const mapFn = sinon.stub().returns(true);
            const jsDeps = new Set(["src/app.js"]);

            fsStub.existsSync.returns(true);

            utils.transformSourceDependencies({ css: null, js: jsDeps, png: null }, mapFn, "testplane");

            assert.calledOnce(mapFn);
            assert.calledWith(mapFn, sinon.match({ reason: "testplane-js-import" }));
        });

        it("should pass 'testplane-assert-view-reference' reason for PNG dependencies", () => {
            const mapFn = sinon.stub().returns(true);
            const pngDeps = new Set(["screenshots/ref.png"]);

            fsStub.existsSync.returns(true);

            utils.transformSourceDependencies({ css: null, js: null, png: pngDeps }, mapFn, "testplane");

            assert.calledOnce(mapFn);
            assert.calledWith(mapFn, sinon.match({ reason: "testplane-assert-view-reference" }));
        });
    });

    describe("mergeSourceDependencies", () => {
        it("should merge two empty dependency objects", () => {
            const a = { css: [], js: [], modules: [], png: [] };
            const b = { css: [], js: [], modules: [], png: [] };

            const result = utils.mergeSourceDependencies(a, b);

            assert.deepEqual(result, { css: [], js: [], modules: [], png: [] });
        });

        it("should merge when first object is empty", () => {
            const a = { css: [], js: [], modules: [], png: [] };
            const b = { css: ["style.css"], js: ["app.js"], modules: ["react"], png: [] };

            const result = utils.mergeSourceDependencies(a, b);

            assert.deepEqual(result, { css: ["style.css"], js: ["app.js"], modules: ["react"], png: [] });
        });

        it("should merge when second object is empty", () => {
            const a = { css: ["style.css"], js: ["app.js"], modules: ["react"], png: [] };
            const b = { css: [], js: [], modules: [], png: [] };

            const result = utils.mergeSourceDependencies(a, b);

            assert.deepEqual(result, { css: ["style.css"], js: ["app.js"], modules: ["react"], png: [] });
        });

        it("should merge sorted arrays maintaining order", () => {
            const a = { css: ["a.css", "c.css"], js: ["a.js", "c.js"], modules: ["lodash", "react"], png: [] };
            const b = { css: ["b.css", "d.css"], js: ["b.js", "d.js"], modules: ["axios", "vue"], png: [] };

            const result = utils.mergeSourceDependencies(a, b);

            assert.deepEqual(result, {
                css: ["a.css", "b.css", "c.css", "d.css"],
                js: ["a.js", "b.js", "c.js", "d.js"],
                modules: ["axios", "lodash", "react", "vue"],
                png: [],
            });
        });

        it("should remove duplicates when merging", () => {
            const a = {
                css: ["common.css", "unique-a.css"],
                js: ["common.js", "unique-a.js"],
                modules: ["react", "unique-a"],
                png: [],
            };
            const b = {
                css: ["common.css", "unique-b.css"],
                js: ["common.js", "unique-b.js"],
                modules: ["react", "unique-b"],
                png: [],
            };

            const result = utils.mergeSourceDependencies(a, b);

            assert.deepEqual(result, {
                css: ["common.css", "unique-a.css", "unique-b.css"],
                js: ["common.js", "unique-a.js", "unique-b.js"],
                modules: ["react", "unique-a", "unique-b"],
                png: [],
            });
        });

        it("should handle arrays with consecutive duplicates", () => {
            const a = { css: ["a.css", "a.css", "b.css"], js: ["a.js", "a.js"], modules: ["react", "react"], png: [] };
            const b = { css: ["a.css", "c.css", "c.css"], js: ["b.js", "b.js"], modules: ["vue", "vue"], png: [] };

            const result = utils.mergeSourceDependencies(a, b);

            assert.deepEqual(result, {
                css: ["a.css", "b.css", "c.css"],
                js: ["a.js", "b.js"],
                modules: ["react", "vue"],
                png: [],
            });
        });

        it("should handle mixed case sorting correctly", () => {
            const a = { css: ["A.css", "c.css"], js: ["A.js", "c.js"], modules: ["React", "lodash"], png: [] };
            const b = { css: ["B.css", "a.css"], js: ["B.js", "a.js"], modules: ["axios", "Vue"], png: [] };

            const result = utils.mergeSourceDependencies(a, b);

            assert.deepEqual(result, {
                css: ["A.css", "B.css", "a.css", "c.css"],
                js: ["A.js", "B.js", "a.js", "c.js"],
                modules: ["axios", "React", "lodash", "Vue"],
                png: [],
            });
        });

        it("should handle arrays of different lengths", () => {
            const a = { css: ["a.css"], js: ["a.js", "b.js", "c.js", "d.js"], modules: ["react"], png: [] };
            const b = { css: ["b.css", "c.css", "d.css"], js: ["e.js"], modules: ["axios", "lodash", "vue"], png: [] };

            const result = utils.mergeSourceDependencies(a, b);

            assert.deepEqual(result, {
                css: ["a.css", "b.css", "c.css", "d.css"],
                js: ["a.js", "b.js", "c.js", "d.js", "e.js"],
                modules: ["axios", "lodash", "react", "vue"],
                png: [],
            });
        });

        it("should handle identical arrays", () => {
            const a = { css: ["style.css"], js: ["app.js"], modules: ["react"], png: [] };
            const b = { css: ["style.css"], js: ["app.js"], modules: ["react"], png: [] };

            const result = utils.mergeSourceDependencies(a, b);

            assert.deepEqual(result, { css: ["style.css"], js: ["app.js"], modules: ["react"], png: [] });
        });

        it("should handle complex real-world scenario", () => {
            const a = {
                css: ["src/components/button.css", "src/styles/main.css"],
                js: ["src/components/button.js", "src/utils/helpers.js"],
                modules: ["@babel/core", "react", "webpack"],
                png: [],
            };
            const b = {
                css: ["src/components/modal.css", "src/styles/main.css"],
                js: ["src/components/modal.js", "src/utils/helpers.js"],
                modules: ["lodash", "react", "vue"],
                png: [],
            };

            const result = utils.mergeSourceDependencies(a, b);

            assert.deepEqual(result, {
                css: ["src/components/button.css", "src/components/modal.css", "src/styles/main.css"],
                js: ["src/components/button.js", "src/components/modal.js", "src/utils/helpers.js"],
                modules: ["@babel/core", "lodash", "react", "vue", "webpack"],
                png: [],
            });
        });

        it("should merge non-empty png arrays", () => {
            const a = { css: [], js: [], modules: [], png: ["a.png", "c.png"] };
            const b = { css: [], js: [], modules: [], png: ["b.png", "d.png"] };

            const result = utils.mergeSourceDependencies(a, b);

            assert.deepEqual(result.png, ["a.png", "b.png", "c.png", "d.png"]);
        });

        it("should preserve original objects without mutation", () => {
            const a = { css: ["a.css"], js: ["a.js"], modules: ["react"], png: [] };
            const b = { css: ["b.css"], js: ["b.js"], modules: ["vue"], png: [] };
            const originalA = JSON.parse(JSON.stringify(a));
            const originalB = JSON.parse(JSON.stringify(b));

            utils.mergeSourceDependencies(a, b);

            assert.deepEqual(a, originalA);
            assert.deepEqual(b, originalB);
        });
    });

    describe("shallowSortObject", () => {
        it("should make result json have ordered properties", () => {
            const obj = {
                c: "3",
                a: "1",
                b: "2",
            };

            utils.shallowSortObject(obj);

            assert.equal(JSON.stringify(obj), '{"a":"1","b":"2","c":"3"}');
        });

        it("should sort object keys alphabetically", () => {
            const obj = {
                zebra: "value1",
                alpha: "value2",
                beta: "value3",
            };

            utils.shallowSortObject(obj);

            const keys = Object.keys(obj);
            assert.deepEqual(keys, ["alpha", "beta", "zebra"]);
        });

        it("should preserve values after sorting", () => {
            const obj = {
                c: { nested: "value3" },
                a: { nested: "value1" },
                b: { nested: "value2" },
            };

            utils.shallowSortObject(obj);

            assert.deepEqual(obj.a, { nested: "value1" });
            assert.deepEqual(obj.b, { nested: "value2" });
            assert.deepEqual(obj.c, { nested: "value3" });
        });

        it("should handle empty object", () => {
            const obj = {};

            utils.shallowSortObject(obj);

            assert.deepEqual(obj, {});
        });
    });

    describe("readHashFileContents", () => {
        let readJsonWithCompressionStub: SinonStub;
        let pathJoinStub: SinonStub;

        beforeEach(() => {
            readJsonWithCompressionStub = sandbox.stub();
            pathJoinStub = sandbox.stub().callsFake((...args) => args.join("/"));

            utils = proxyquire("src/browser/cdp/selectivity/utils", {
                fs: fsStub,
                path: { ...pathStub, join: pathJoinStub },
                "@jridgewell/trace-mapping": {
                    TraceMap: traceMapStub,
                    originalPositionFor: originalPositionForStub,
                    generatedPositionFor: generatedPositionForStub,
                    GREATEST_LOWER_BOUND,
                    LEAST_UPPER_BOUND,
                },
                "../../../utils/fs": {
                    softFileURLToPath: softFileURLToPathStub,
                },
                "./json-utils": {
                    readJsonWithCompression: readJsonWithCompressionStub,
                },
            });
        });

        it("should read hash file contents successfully", async () => {
            const mockHashContents = {
                files: { "src/app.js": "hash1" },
                modules: { "node_modules/react": "hash2" },
                patterns: { "src/**/*.js": "hash3" },
            };
            readJsonWithCompressionStub.resolves(mockHashContents);

            const result = await utils.readHashFileContents("/test/selectivity/hashes.json", "none");

            assert.deepEqual(result, mockHashContents);
            assert.calledWith(readJsonWithCompressionStub, "/test/selectivity/hashes.json", "none", {
                defaultValue: { files: {}, modules: {}, patterns: {} },
            });
        });

        it("should return default value when file read fails", async () => {
            readJsonWithCompressionStub.rejects(new Error("File not found"));

            const result = await utils.readHashFileContents("/test/selectivity/hashes.json", "gz");

            assert.deepEqual(result, { files: {}, modules: {}, patterns: {} });
        });

        it("should ensure all required properties exist", async () => {
            const incompleteHashContents = {
                files: { "src/app.js": "hash1" },
                // missing modules and patterns
            };
            readJsonWithCompressionStub.resolves(incompleteHashContents);

            const result = await utils.readHashFileContents("/test/selectivity/hashes.json", "br");

            assert.deepEqual(result, {
                files: { "src/app.js": "hash1" },
                modules: {},
                patterns: {},
            });
        });

        it("should handle null/undefined properties", async () => {
            const hashContentsWithNulls = {
                files: null,
                modules: undefined,
                patterns: { "src/**/*.js": "hash3" },
            };
            readJsonWithCompressionStub.resolves(hashContentsWithNulls);

            const result = await utils.readHashFileContents("/test/selectivity/hashes.json", "zstd");

            assert.deepEqual(result, {
                files: {},
                modules: {},
                patterns: { "src/**/*.js": "hash3" },
            });
        });
    });

    describe("readTestDependencies", () => {
        let readJsonWithCompressionStub: SinonStub;
        let pathJoinStub: SinonStub;

        beforeEach(() => {
            readJsonWithCompressionStub = sandbox.stub();
            pathJoinStub = sandbox.stub().callsFake((...args) => args.join("/"));

            utils = proxyquire("src/browser/cdp/selectivity/utils", {
                fs: fsStub,
                path: { ...pathStub, join: pathJoinStub },
                "@jridgewell/trace-mapping": {
                    TraceMap: traceMapStub,
                    originalPositionFor: originalPositionForStub,
                    generatedPositionFor: generatedPositionForStub,
                    GREATEST_LOWER_BOUND,
                    LEAST_UPPER_BOUND,
                },
                "../../../utils/fs": {
                    softFileURLToPath: softFileURLToPathStub,
                },
                "./json-utils": {
                    readJsonWithCompression: readJsonWithCompressionStub,
                },
            });
        });

        it("should read test dependencies successfully", async () => {
            const mockTest = {
                id: "test-123",
                title: "Test case",
                file: "test.js",
                location: { line: 1, column: 1 },
                fn: sandbox.stub(),
                clone: sandbox.stub(),
                assign: sandbox.stub(),
            } as any;
            const mockDependencies: TestDependenciesFileContents = {
                chrome: {
                    browser: {
                        css: ["src/styles.css"],
                        js: ["src/app.js"],
                        modules: ["react"],
                        png: [],
                    },
                },
            };
            readJsonWithCompressionStub.resolves(mockDependencies);

            const result = await utils.readTestDependencies("/test/selectivity/tests", mockTest, "none");

            assert.deepEqual(result, mockDependencies);
            assert.calledWith(readJsonWithCompressionStub, "/test/selectivity/tests/test-123.json", "none", {
                defaultValue: {},
            });
        });

        it("should return empty object when file read fails", async () => {
            const mockTest = {
                id: "test-456",
                title: "Another test",
                file: "test.js",
                location: { line: 1, column: 1 },
                fn: sandbox.stub(),
                clone: sandbox.stub(),
                assign: sandbox.stub(),
            } as any;
            readJsonWithCompressionStub.rejects(new Error("File not found"));

            const result = await utils.readTestDependencies("/test/selectivity/tests", mockTest, "gz");

            assert.deepEqual(result, {});
        });

        it("should handle different compression types", async () => {
            const mockTest = {
                id: "test-789",
                title: "Compressed test",
                file: "test.js",
                location: { line: 1, column: 1 },
                fn: sandbox.stub(),
                clone: sandbox.stub(),
                assign: sandbox.stub(),
            } as any;
            const mockDependencies = {
                firefox: {
                    browser: {
                        css: ["src/theme.css"],
                        js: [],
                        modules: [],
                        png: [],
                    },
                },
            };
            readJsonWithCompressionStub.resolves(mockDependencies);

            const result = await utils.readTestDependencies("/test/selectivity/tests", mockTest, "br");

            assert.deepEqual(result, mockDependencies);
            assert.calledWith(readJsonWithCompressionStub, "/test/selectivity/tests/test-789.json", "br", {
                defaultValue: {},
            });
        });

        it("should work with complex test dependencies structure", async () => {
            const mockTest = {
                id: "complex-test",
                title: "Complex test case",
                file: "test.js",
                location: { line: 1, column: 1 },
                fn: sandbox.stub(),
                clone: sandbox.stub(),
                assign: sandbox.stub(),
            } as any;
            const mockDependencies = {
                chrome: {
                    browser: {
                        css: ["src/styles.css", "src/components.css"],
                        js: [],
                        modules: ["styled-components"],
                        png: [],
                    },
                    testplane: {
                        css: [],
                        js: ["src/app.js", "src/utils.js"],
                        modules: ["react", "lodash"],
                        png: [],
                    },
                },
                firefox: {
                    browser: {
                        css: ["src/styles.css"],
                        js: [],
                        modules: [],
                        png: [],
                    },
                    testplane: {
                        css: [],
                        js: ["src/app.js"],
                        modules: ["react"],
                        png: [],
                    },
                },
            };
            readJsonWithCompressionStub.resolves(mockDependencies);

            const result = await utils.readTestDependencies("/test/selectivity/tests", mockTest, "zstd");

            assert.deepEqual(result, mockDependencies);
            assert.calledWith(readJsonWithCompressionStub, "/test/selectivity/tests/complex-test.json", "zstd", {
                defaultValue: {},
            });
        });

        it("should restore missing dependency properties", async () => {
            const mockTest = {
                id: "old-format-test",
                title: "Old format test",
                file: "test.js",
                location: { line: 1, column: 1 },
                fn: sandbox.stub(),
                clone: sandbox.stub(),
                assign: sandbox.stub(),
            } as any;
            const oldFormatDependencies = {
                chrome: {
                    browser: {
                        css: ["src/styles.css"],
                        modules: ["react"],
                    },
                    testplane: {
                        js: ["src/utils.js"],
                    },
                },
            };
            readJsonWithCompressionStub.resolves(oldFormatDependencies);

            const result = await utils.readTestDependencies("/test/selectivity/tests", mockTest, "none");
            const completeExpectedBrowserDependencies: NormalizedDependencies = {
                css: ["src/styles.css"],
                js: [],
                modules: ["react"],
                png: [],
            };

            const completeExpectedTestplaneDependencies: NormalizedDependencies = {
                css: [],
                js: ["src/utils.js"],
                modules: [],
                png: [],
            };

            assert.deepEqual(result, {
                chrome: {
                    browser: completeExpectedBrowserDependencies,
                    testplane: completeExpectedTestplaneDependencies,
                },
            });
        });
    });
});
