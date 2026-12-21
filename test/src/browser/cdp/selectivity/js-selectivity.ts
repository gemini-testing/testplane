import sinon, { type SinonStub, type SinonStubbedInstance } from "sinon";
import proxyquire from "proxyquire";
import type { CDPTarget } from "src/browser/cdp/domains/target";
import type { CDPDebugger } from "src/browser/cdp/domains/debugger";
import type { CDPProfiler } from "src/browser/cdp/domains/profiler";
import type { CDPRuntime } from "src/browser/cdp/domains/runtime";
import type { CDP } from "src/browser/cdp";

describe("CDP/Selectivity/JSSelectivity", () => {
    const sandbox = sinon.createSandbox();
    let JSSelectivity: typeof import("src/browser/cdp/selectivity/js-selectivity").JSSelectivity;
    let cdpMock: {
        target: SinonStubbedInstance<CDPTarget>;
        debugger: SinonStubbedInstance<CDPDebugger>;
        profiler: SinonStubbedInstance<CDPProfiler>;
        runtime: SinonStubbedInstance<CDPRuntime>;
    };
    let fetchTextWithBrowserFallbackStub: SinonStub;
    let extractSourceFilesDepsStub: SinonStub;
    let parseSourceMapRangesStub: SinonStub;
    let urlResolveStub: SinonStub;
    let groupByStub: SinonStub;
    let isDataProtocolStub: SinonStub;

    const CacheType = { Asset: "a" };

    let getCachedSelectivityFileStub: SinonStub;
    let hasCachedSelectivityFileStub: SinonStub;
    let setCachedSelectivityFileStub: SinonStub;

    const sessionId = "test-session-id";
    const sourceRoot = "/test/source-root";

    beforeEach(() => {
        cdpMock = {
            target: { setAutoAttach: sandbox.stub().resolves() } as SinonStubbedInstance<CDPTarget>,
            debugger: {
                enable: sandbox.stub().resolves(),
                on: sandbox.stub(),
                off: sandbox.stub(),
                resume: sandbox.stub().resolves(),
                getScriptSource: sandbox
                    .stub()
                    .resolves({ scriptSource: "mock source\n//# sourceMappingURL=app.js.map" }),
            } as SinonStubbedInstance<CDPDebugger>,
            profiler: {
                enable: sandbox.stub().resolves(),
                startPreciseCoverage: sandbox.stub().resolves(),
                stopPreciseCoverage: sandbox.stub().resolves(),
                takePreciseCoverage: sandbox.stub().resolves({ result: [] }),
            } as SinonStubbedInstance<CDPProfiler>,
            runtime: {} as SinonStubbedInstance<CDPRuntime>,
        };

        fetchTextWithBrowserFallbackStub = sandbox.stub().resolves("mock source map");
        extractSourceFilesDepsStub = sandbox.stub().returns(new Set(["src/app.js", "src/utils.js"]));
        parseSourceMapRangesStub = sandbox.stub().resolves({ offset: [0], filename: ["src/app.js"] });
        urlResolveStub = sandbox.stub().returnsArg(1);
        groupByStub = sandbox.stub().callsFake((arr, key) => {
            const result: Record<string, any[]> = {};
            arr.forEach((item: any) => {
                const keyValue = item[key];
                if (!result[keyValue]) result[keyValue] = [];
                result[keyValue].push(item);
            });
            return result;
        });
        isDataProtocolStub = sandbox.stub().callsFake((url: string) => url.startsWith("data:"));

        getCachedSelectivityFileStub = sandbox.stub().resolves("mock source map");
        hasCachedSelectivityFileStub = sandbox.stub().resolves(false);
        setCachedSelectivityFileStub = sandbox.stub().resolves();

        JSSelectivity = proxyquire("src/browser/cdp/selectivity/js-selectivity", {
            lodash: { groupBy: groupByStub },
            "node:url": { resolve: urlResolveStub },
            "./utils": {
                extractSourceFilesDeps: extractSourceFilesDepsStub,
                parseSourceMapRanges: parseSourceMapRangesStub,
                fetchTextWithBrowserFallback: fetchTextWithBrowserFallbackStub,
                isDataProtocol: isDataProtocolStub,
            },
            "./fs-cache": {
                CacheType,
                getCachedSelectivityFile: getCachedSelectivityFileStub,
                hasCachedSelectivityFile: hasCachedSelectivityFileStub,
                setCachedSelectivityFile: setCachedSelectivityFileStub,
            },
        }).JSSelectivity;
    });

    afterEach(() => {
        sandbox.restore();
    });

    describe("start", () => {
        it("should set up CDP connections and start coverage", async () => {
            const jsSelectivity = new JSSelectivity(cdpMock as unknown as CDP, sessionId, sourceRoot, null);

            await jsSelectivity.start();

            assert.calledWith(cdpMock.profiler.startPreciseCoverage, sessionId, {
                callCount: false,
                detailed: false,
                allowTriggeredUpdates: false,
            });
            assert.calledOnce(cdpMock.debugger.on); // scriptParsed event only
            assert.calledOnceWithExactly(cdpMock.debugger.enable, sessionId);
            assert.callOrder(cdpMock.debugger.on, cdpMock.debugger.enable, cdpMock.profiler.startPreciseCoverage);
        });

        it("should collect scripts replayed while enabling Debugger", async () => {
            const jsSelectivity = new JSSelectivity(cdpMock as unknown as CDP, sessionId, sourceRoot, null);
            cdpMock.debugger.enable.callsFake(async () => {
                cdpMock.debugger.on
                    .getCall(0)
                    .args[1](
                        { scriptId: "existing", url: "http://example.com/app.js", sourceMapURL: "app.js.map" },
                        sessionId,
                    );
            });
            cdpMock.profiler.takePreciseCoverage.resolves({
                timestamp: 1,
                result: [{ scriptId: "existing", url: "http://example.com/app.js", functions: [] }],
            });

            await jsSelectivity.start();
            const dependencies = await jsSelectivity.stop();

            assert.deepEqual(Array.from(dependencies || []).sort(), ["src/app.js", "src/utils.js"]);
            assert.calledOnceWithExactly(cdpMock.debugger.getScriptSource, sessionId, "existing");
        });

        it("should handle scriptParsed events when there is no cache", async () => {
            const jsSelectivity = new JSSelectivity(cdpMock as unknown as CDP, sessionId, sourceRoot, null);
            const hasCachedSelectivityFileStubResult = Promise.resolve(false);
            const fetchTextWithBrowserFallbackStubResult = Promise.resolve("src");
            hasCachedSelectivityFileStub.returns(hasCachedSelectivityFileStubResult);
            fetchTextWithBrowserFallbackStub.returns(fetchTextWithBrowserFallbackStubResult);

            await jsSelectivity.start();

            const scriptParsedHandler = cdpMock.debugger.on.getCall(0).args[1];

            const scriptParsedEvent = {
                scriptId: "script-123",
                url: "http://example.com/app.js",
                sourceMapURL: "app.js.map",
            };

            scriptParsedHandler(scriptParsedEvent, sessionId);

            await hasCachedSelectivityFileStubResult;
            await fetchTextWithBrowserFallbackStubResult;

            assert.calledWith(cdpMock.debugger.getScriptSource, sessionId, "script-123");
            assert.calledWith(fetchTextWithBrowserFallbackStub, "app.js.map", cdpMock.runtime, sessionId);
            assert.calledWith(setCachedSelectivityFileStub, CacheType.Asset, "app.js.map");
        });

        it("should handle scriptParsed events when there is cache", async () => {
            const jsSelectivity = new JSSelectivity(cdpMock as unknown as CDP, sessionId, sourceRoot, null);
            const hasCachedSelectivityFileStubResult = Promise.resolve(true);
            const getCachedSelectivityFileStubResult = Promise.resolve("src");
            hasCachedSelectivityFileStub.returns(hasCachedSelectivityFileStubResult);
            getCachedSelectivityFileStub.returns(getCachedSelectivityFileStubResult);

            await jsSelectivity.start();

            const scriptParsedHandler = cdpMock.debugger.on.getCall(0).args[1];

            const scriptParsedEvent = {
                scriptId: "script-123",
                url: "http://example.com/app.js",
                sourceMapURL: "app.js.map",
            };

            scriptParsedHandler(scriptParsedEvent, sessionId);

            await hasCachedSelectivityFileStubResult;

            assert.calledWith(hasCachedSelectivityFileStub, CacheType.Asset, "app.js.map");
            assert.calledWith(hasCachedSelectivityFileStub, CacheType.Asset, "http://example.com/app.js");
            assert.neverCalledWith(cdpMock.debugger.getScriptSource, sessionId, "script-123");
            assert.neverCalledWith(fetchTextWithBrowserFallbackStub, "app.js.map", cdpMock.runtime, sessionId);
            assert.neverCalledWith(setCachedSelectivityFileStub, CacheType.Asset, "app.js.map");
        });

        it("should handle scriptParsed events for inline source maps", async () => {
            const jsSelectivity = new JSSelectivity(cdpMock as unknown as CDP, sessionId, sourceRoot, null);
            const hasCachedSelectivityFileStubResult = Promise.resolve(true);
            const getCachedSelectivityFileStubResult = Promise.resolve("src");
            hasCachedSelectivityFileStub.returns(hasCachedSelectivityFileStubResult);
            getCachedSelectivityFileStub.returns(getCachedSelectivityFileStubResult);

            await jsSelectivity.start();

            const scriptParsedHandler = cdpMock.debugger.on.getCall(0).args[1];

            const sourceMapURL = "data:application/json;base64,eyJ2ZXJzaW9uIjozfQ==";
            const scriptParsedEvent = {
                scriptId: "script-123",
                url: "http://example.com/app.js",
                sourceMapURL: "data:application/json;base64,eyJ2ZXJzaW9uIjozfQ==",
            };

            scriptParsedHandler(scriptParsedEvent, sessionId);

            await hasCachedSelectivityFileStubResult;

            assert.neverCalledWith(hasCachedSelectivityFileStub, CacheType.Asset, sourceMapURL);
            assert.calledWith(fetchTextWithBrowserFallbackStub, sourceMapURL);
        });

        it("should handle scriptParsed events without URL or sourceMapURL", async () => {
            const jsSelectivity = new JSSelectivity(cdpMock as unknown as CDP, sessionId, sourceRoot, null);

            await jsSelectivity.start();

            const scriptParsedHandler = cdpMock.debugger.on.getCall(0).args[1];

            const scriptParsedEvent = {
                scriptId: "script-123",
                url: "",
                sourceMapURL: "",
            };

            scriptParsedHandler(scriptParsedEvent, sessionId);

            assert.notCalled(cdpMock.debugger.getScriptSource);
            assert.notCalled(fetchTextWithBrowserFallbackStub);
        });
    });

    describe("takeCoverageSnapshot", () => {
        it("should call takePreciseCoverage with sessionId", async () => {
            const jsSelectivity = new JSSelectivity(cdpMock as unknown as CDP, sessionId, sourceRoot, null);

            await jsSelectivity.start();
            await jsSelectivity.takeCoverageSnapshot();

            assert.calledWith(cdpMock.profiler.takePreciseCoverage, sessionId);
        });

        it("should fetch sources for unknown scripts", async () => {
            cdpMock.profiler.takePreciseCoverage.resolves({
                timestamp: 100500,
                result: [
                    {
                        scriptId: "script-999",
                        url: "http://example.com/bundle.js",
                        functions: [
                            {
                                functionName: "bar",
                                isBlockCoverage: false,
                                ranges: [{ startOffset: 0, endOffset: 30, count: 1 }],
                            },
                        ],
                    },
                ],
            });
            cdpMock.debugger.getScriptSource.resolves({
                scriptSource: "mock source\n//# sourceMappingURL=bundle.js.map",
            });

            const jsSelectivity = new JSSelectivity(cdpMock as unknown as CDP, sessionId, sourceRoot, null);

            await jsSelectivity.start();
            await jsSelectivity.takeCoverageSnapshot();

            assert.calledWith(cdpMock.debugger.getScriptSource, sessionId, "script-999");
        });

        it("should not re-fetch already known scripts", async () => {
            cdpMock.profiler.takePreciseCoverage.resolves({
                timestamp: 100500,
                result: [
                    {
                        scriptId: "script-123",
                        url: "http://example.com/app.js",
                        functions: [
                            {
                                functionName: "foo",
                                isBlockCoverage: false,
                                ranges: [{ startOffset: 0, endOffset: 30, count: 1 }],
                            },
                        ],
                    },
                ],
            });

            const jsSelectivity = new JSSelectivity(cdpMock as unknown as CDP, sessionId, sourceRoot, null);

            await jsSelectivity.start();

            const scriptParsedHandler = cdpMock.debugger.on.getCall(0).args[1];
            scriptParsedHandler(
                { scriptId: "script-123", url: "http://example.com/app.js", sourceMapURL: "app.js.map" },
                sessionId,
            );

            await jsSelectivity.takeCoverageSnapshot();

            // getScriptSource is called by _processScript (from scriptParsed), not by _ensureScriptsAreLoading
            assert.calledOnce(cdpMock.debugger.getScriptSource);
        });

        it("should accumulate coverage results used by stop()", async () => {
            cdpMock.profiler.takePreciseCoverage
                .onFirstCall()
                .resolves({
                    timestamp: 100500,
                    result: [
                        {
                            scriptId: "script-123",
                            url: "http://example.com/app.js",
                            functions: [
                                {
                                    functionName: "foo",
                                    isBlockCoverage: false,
                                    ranges: [{ startOffset: 0, endOffset: 30, count: 1 }],
                                },
                            ],
                        },
                    ],
                })
                .onSecondCall()
                .resolves({
                    timestamp: 100600,
                    result: [
                        {
                            scriptId: "script-123",
                            url: "http://example.com/app.js",
                            functions: [
                                {
                                    functionName: "bar",
                                    isBlockCoverage: false,
                                    ranges: [{ startOffset: 30, endOffset: 60, count: 1 }],
                                },
                            ],
                        },
                    ],
                });
            cdpMock.debugger.getScriptSource.resolves({
                scriptSource: "mock source\n//# sourceMappingURL=app.js.map",
            });
            extractSourceFilesDepsStub.returns(new Set(["src/app.js"]));

            const jsSelectivity = new JSSelectivity(cdpMock as unknown as CDP, sessionId, sourceRoot, null);

            await jsSelectivity.start();
            await jsSelectivity.takeCoverageSnapshot();
            const result = await jsSelectivity.stop();

            assert.deepEqual(Array.from(result || []), ["src/app.js"]);
            // takePreciseCoverage is called once by takeCoverageSnapshot and once by stop
            assert.calledTwice(cdpMock.profiler.takePreciseCoverage);
        });
    });

    describe("foreign tab coverage", () => {
        for (const method of ["takeCoverageSnapshot", "flushPage", "stop"] as const) {
            it(`should ignore a missing foreign script during ${method} without fetching its URL`, async () => {
                const jsSelectivity = new JSSelectivity(cdpMock as unknown as CDP, sessionId, sourceRoot, null);
                const foreignId = "foreign";
                const foreignUrl = "cookie-law-info-js-extra";
                const missingScriptError = Object.assign(new Error(`No script for id: ${foreignId}`), {
                    code: -32000,
                });
                cdpMock.debugger.getScriptSource.withArgs(sessionId, foreignId).rejects(missingScriptError);
                cdpMock.profiler.takePreciseCoverage.resolves({
                    timestamp: 1,
                    result: [
                        { scriptId: "main", url: "http://example.com/main.js", functions: [] },
                        { scriptId: "frame", url: "http://example.com/frame.js", functions: [] },
                        { scriptId: foreignId, url: foreignUrl, functions: [] },
                    ],
                });

                await jsSelectivity.start();
                const scriptParsed = cdpMock.debugger.on.getCall(0).args[1];
                for (const scriptId of ["main", "frame"]) {
                    scriptParsed(
                        { scriptId, url: `http://example.com/${scriptId}.js`, sourceMapURL: `${scriptId}.js.map` },
                        sessionId,
                    );
                }
                // A shared CDP connection also receives events from other sessions.
                scriptParsed({ scriptId: foreignId, url: foreignUrl, sourceMapURL: "foreign.map" }, "popup-session");

                await jsSelectivity[method]();

                assert.calledTwice(extractSourceFilesDepsStub);
                assert.neverCalledWith(fetchTextWithBrowserFallbackStub, foreignUrl);
                assert.neverCalledWith(setCachedSelectivityFileStub, CacheType.Asset, foreignUrl);
                assert.calledWith(cdpMock.debugger.getScriptSource, sessionId, "main");
                assert.calledWith(cdpMock.debugger.getScriptSource, sessionId, "frame");
            });
        }

        it("should preserve a script with the same sourceURL in the collecting session", async () => {
            const jsSelectivity = new JSSelectivity(cdpMock as unknown as CDP, sessionId, sourceRoot, null);
            const url = "cookie-law-info-js-extra";
            cdpMock.profiler.takePreciseCoverage.resolves({
                timestamp: 1,
                result: [{ scriptId: "own", url, functions: [] }],
            });

            await jsSelectivity.start();
            cdpMock.debugger.on.getCall(0).args[1]({ scriptId: "own", url, sourceMapURL: "own.map" }, sessionId);
            const dependencies = await jsSelectivity.stop();

            assert.deepEqual(Array.from(dependencies || []).sort(), ["src/app.js", "src/utils.js"]);
        });

        it("should collect a local script reusing an ignored foreign id and URL", async () => {
            const jsSelectivity = new JSSelectivity(cdpMock as unknown as CDP, sessionId, sourceRoot, null);
            const scriptId = "reused";
            const url = "cookie-law-info-js-extra";
            cdpMock.profiler.takePreciseCoverage.resolves({
                timestamp: 1,
                result: [{ scriptId, url, functions: [] }],
            });
            cdpMock.debugger.getScriptSource.rejects(
                Object.assign(new Error(`No script for id: ${scriptId}`), { code: -32000 }),
            );
            await jsSelectivity.start();
            await jsSelectivity.takeCoverageSnapshot();
            assert.notCalled(extractSourceFilesDepsStub);

            cdpMock.debugger.getScriptSource.resolves({ scriptSource: "own source" });
            cdpMock.debugger.on.getCall(0).args[1]({ scriptId, url, sourceMapURL: "own.map", hash: "own" }, sessionId);
            const dependencies = await jsSelectivity.stop();

            assert.deepEqual(Array.from(dependencies || []).sort(), ["src/app.js", "src/utils.js"]);
            assert.calledOnce(extractSourceFilesDepsStub);
        });
    });

    describe("page boundaries", () => {
        const coverageForScript = (scriptId: string, url: string): any => ({
            timestamp: 1,
            result: [
                {
                    scriptId,
                    url,
                    functions: [
                        {
                            functionName: "f",
                            isBlockCoverage: false,
                            ranges: [{ startOffset: 0, endOffset: 10, count: 1 }],
                        },
                    ],
                },
            ],
        });

        it("takeCoverageSnapshot should NOT reset precise coverage (leaving page still alive)", async () => {
            const jsSelectivity = new JSSelectivity(cdpMock as unknown as CDP, sessionId, sourceRoot, null);

            await jsSelectivity.start();
            await jsSelectivity.takeCoverageSnapshot();

            assert.notCalled(cdpMock.profiler.stopPreciseCoverage);
        });

        it("flushPage should reset precise coverage", async () => {
            const jsSelectivity = new JSSelectivity(cdpMock as unknown as CDP, sessionId, sourceRoot, null);

            await jsSelectivity.start();
            await jsSelectivity.flushPage();

            assert.calledOnceWith(cdpMock.profiler.stopPreciseCoverage, sessionId);
            // once in start(), once when resetting in flushPage
            assert.calledTwice(cdpMock.profiler.startPreciseCoverage);
            assert.alwaysCalledWith(cdpMock.profiler.startPreciseCoverage, sessionId, {
                callCount: false,
                detailed: false,
                allowTriggeredUpdates: false,
            });
        });

        it("should load an unavailable stale script by URL at a page boundary", async () => {
            const scriptId = "42";
            const sourceUrl = "https://mc.yandex.ru/metrika/watch.js";
            const missingScriptError = Object.assign(
                new Error(`No script for id: ${scriptId}\n\tErrorCode: -32000\n\tRequest ID: 56`),
                { code: -32000 },
            );
            const jsSelectivity = new JSSelectivity(cdpMock as unknown as CDP, sessionId, sourceRoot, null);

            await jsSelectivity.start();
            // Ownership must survive a page-cache reset, even when parsed metadata had no URL.
            cdpMock.debugger.on.getCall(0).args[1]({ scriptId, url: "" }, sessionId);
            await jsSelectivity.flushPage();
            cdpMock.profiler.takePreciseCoverage.resetHistory();

            cdpMock.profiler.takePreciseCoverage.resolves(coverageForScript(scriptId, sourceUrl));
            cdpMock.debugger.getScriptSource.rejects(missingScriptError);
            fetchTextWithBrowserFallbackStub.resolves("source without source maps");

            await jsSelectivity.flushPage();

            assert.calledOnceWithExactly(fetchTextWithBrowserFallbackStub, sourceUrl, cdpMock.runtime, sessionId);
            assert.notCalled(parseSourceMapRangesStub);
            assert.notCalled(extractSourceFilesDepsStub);
        });

        it("should preserve unload-tail dependencies loaded through the source URL fallback", async () => {
            const scriptId = "42";
            const sourceUrl = "https://example.com/app.js";
            const missingScriptError = Object.assign(
                new Error(`No script for id: ${scriptId}\n\tErrorCode: -32000\n\tRequest ID: 56`),
                { code: -32000 },
            );
            const jsSelectivity = new JSSelectivity(cdpMock as unknown as CDP, sessionId, sourceRoot, null);

            await jsSelectivity.start();
            // Ownership must survive a page-cache reset, even when parsed metadata had no URL.
            cdpMock.debugger.on.getCall(0).args[1]({ scriptId, url: "" }, sessionId);
            await jsSelectivity.flushPage();
            cdpMock.profiler.takePreciseCoverage.resetHistory();

            cdpMock.profiler.takePreciseCoverage
                .onFirstCall()
                .resolves(coverageForScript(scriptId, sourceUrl))
                .onSecondCall()
                .resolves({ timestamp: 2, result: [] });
            cdpMock.debugger.getScriptSource.rejects(missingScriptError);
            fetchTextWithBrowserFallbackStub.resolves("source\n//# sourceMappingURL=app.js.map");

            await jsSelectivity.flushPage();

            const dependencies = await jsSelectivity.stop();

            assert.deepEqual(Array.from(dependencies || []).sort(), ["src/app.js", "src/utils.js"]);
            assert.calledOnceWithExactly(fetchTextWithBrowserFallbackStub, sourceUrl, cdpMock.runtime, sessionId);
        });

        it("should fall back when stale source loading was started by scriptParsed", async () => {
            const scriptId = "42";
            const sourceUrl = "https://mc.yandex.ru/metrika/watch.js";
            const missingScriptError = Object.assign(
                new Error(`No script for id: ${scriptId}\n\tErrorCode: -32000\n\tRequest ID: 56`),
                { code: -32000 },
            );
            const jsSelectivity = new JSSelectivity(cdpMock as unknown as CDP, sessionId, sourceRoot, null);

            cdpMock.profiler.takePreciseCoverage.resolves(coverageForScript(scriptId, sourceUrl));
            cdpMock.debugger.getScriptSource.rejects(missingScriptError);
            fetchTextWithBrowserFallbackStub.callsFake((url: string) => {
                return Promise.resolve(url === sourceUrl ? "source" : "source map");
            });

            await jsSelectivity.start();

            const scriptParsedHandler = cdpMock.debugger.on.getCall(0).args[1];

            scriptParsedHandler({ scriptId, url: sourceUrl, sourceMapURL: "watch.js.map" }, sessionId);

            await jsSelectivity.flushPage();

            assert.calledOnceWithExactly(cdpMock.debugger.getScriptSource, sessionId, scriptId);
            assert.calledWithExactly(fetchTextWithBrowserFallbackStub, sourceUrl, cdpMock.runtime, sessionId);
        });

        it("should fail a page boundary when the source URL fallback also fails", async () => {
            const scriptId = "42";
            const sourceUrl = "https://mc.yandex.ru/metrika/watch.js";
            const missingScriptError = Object.assign(new Error(`No script for id: ${scriptId}`), { code: -32000 });
            const jsSelectivity = new JSSelectivity(cdpMock as unknown as CDP, sessionId, sourceRoot, null);

            await jsSelectivity.start();
            // Ownership must survive a page-cache reset, even when parsed metadata had no URL.
            cdpMock.debugger.on.getCall(0).args[1]({ scriptId, url: "" }, sessionId);
            await jsSelectivity.flushPage();
            cdpMock.profiler.takePreciseCoverage.resetHistory();

            cdpMock.profiler.takePreciseCoverage.resolves(coverageForScript(scriptId, sourceUrl));
            cdpMock.debugger.getScriptSource.rejects(missingScriptError);
            fetchTextWithBrowserFallbackStub.rejects(new Error("fetch failed"));

            await assert.isRejected(
                jsSelectivity.flushPage(),
                `JS Selectivity: Couldn't load source code from ${sourceUrl}`,
            );
        });

        for (const error of [
            Object.assign(new Error("No script for id: 420"), { code: -32000 }),
            Object.assign(new Error("No script for id: 42"), { code: -32001 }),
        ]) {
            it(`should not ignore a different missing-script error at a page boundary: ${error.message}`, async () => {
                const scriptId = "42";
                const sourceUrl = "https://mc.yandex.ru/metrika/watch.js";
                const jsSelectivity = new JSSelectivity(cdpMock as unknown as CDP, sessionId, sourceRoot, null);

                cdpMock.profiler.takePreciseCoverage.resolves(coverageForScript(scriptId, sourceUrl));
                cdpMock.debugger.getScriptSource.rejects(error);

                await jsSelectivity.start();

                await assert.isRejected(
                    jsSelectivity.flushPage(),
                    `JS Selectivity: Couldn't load source code from ${sourceUrl}`,
                );
            });
        }

        it("should not ignore an unavailable script while stopping", async () => {
            const scriptId = "42";
            const sourceUrl = "https://mc.yandex.ru/metrika/watch.js";
            const missingScriptError = Object.assign(
                new Error(`No script for id: ${scriptId}\n\tErrorCode: -32000\n\tRequest ID: 56`),
                { code: -32000 },
            );
            const jsSelectivity = new JSSelectivity(cdpMock as unknown as CDP, sessionId, sourceRoot, null);

            await jsSelectivity.start();
            // Ownership must survive a page-cache reset, even when parsed metadata had no URL.
            cdpMock.debugger.on.getCall(0).args[1]({ scriptId, url: "" }, sessionId);
            await jsSelectivity.flushPage();
            cdpMock.profiler.takePreciseCoverage.resetHistory();

            cdpMock.profiler.takePreciseCoverage.resolves(coverageForScript(scriptId, sourceUrl));
            cdpMock.debugger.getScriptSource.rejects(missingScriptError);
            fetchTextWithBrowserFallbackStub.rejects(new Error("fetch failed"));

            await assert.isRejected(
                jsSelectivity.stop(),
                `JS Selectivity: Couldn't load source code from ${sourceUrl}`,
            );
        });

        it("flushPage should clear script maps so a reused scriptId is treated as a new script", async () => {
            const jsSelectivity = new JSSelectivity(cdpMock as unknown as CDP, sessionId, sourceRoot, null);

            await jsSelectivity.start();

            const scriptParsedHandler = cdpMock.debugger.on.getCall(0).args[1];

            // Page 1: script "10" belongs to http://page1/app.js
            scriptParsedHandler({ scriptId: "10", url: "http://page1/app.js", sourceMapURL: "app.js.map" }, sessionId);

            await jsSelectivity.flushPage();

            // Page 2 reuses scriptId "10" for a different script
            scriptParsedHandler({ scriptId: "10", url: "http://page2/app.js", sourceMapURL: "app.js.map" }, sessionId);

            cdpMock.profiler.takePreciseCoverage.resolves({ timestamp: 2, result: [] });
            await jsSelectivity.stop();

            // Maps were cleared on flushPage, so page 2's "10" is fetched fresh instead of reusing page 1's mapping
            assert.calledTwice(cdpMock.debugger.getScriptSource);
            assert.alwaysCalledWith(cdpMock.debugger.getScriptSource, sessionId, "10");
        });

        it("should re-resolve a scriptId reused for different content (hash change) within one page", async () => {
            const jsSelectivity = new JSSelectivity(cdpMock as unknown as CDP, sessionId, sourceRoot, null);

            await jsSelectivity.start();

            const scriptParsedHandler = cdpMock.debugger.on.getCall(0).args[1];

            // Same scriptId "10", first script (hash AAA)
            scriptParsedHandler(
                { scriptId: "10", url: "http://page/a.js", sourceMapURL: "a.js.map", hash: "AAA" },
                sessionId,
            );

            // scriptId "10" reused for a DIFFERENT script (hash BBB) — no page boundary in between
            scriptParsedHandler(
                { scriptId: "10", url: "http://page/b.js", sourceMapURL: "b.js.map", hash: "BBB" },
                sessionId,
            );

            cdpMock.profiler.takePreciseCoverage.resolves({ timestamp: 1, result: [] });
            await jsSelectivity.stop();

            // Hash change drops the stale mapping, so the new script is fetched fresh instead of reusing a.js
            assert.calledTwice(cdpMock.debugger.getScriptSource);
            assert.alwaysCalledWith(cdpMock.debugger.getScriptSource, sessionId, "10");
        });

        it("should propagate (not swallow) when coverage fails to resolve", async () => {
            hasCachedSelectivityFileStub.resolves(false);
            getCachedSelectivityFileStub.resolves(null);
            cdpMock.debugger.getScriptSource.rejects(new Error("boom"));
            cdpMock.profiler.takePreciseCoverage.resolves(coverageForScript("3", "http://page1/app.js"));

            const jsSelectivity = new JSSelectivity(cdpMock as unknown as CDP, sessionId, sourceRoot, null);

            await jsSelectivity.start();

            // Missing a dependency is worse than failing the test — the error must surface, not be swallowed
            await assert.isRejected(
                jsSelectivity.takeCoverageSnapshot(),
                "JS Selectivity: Couldn't load source code from http://page1/app.js",
            );
        });
    });

    describe("unhashed scriptId reuse", () => {
        const scriptId = "reused-id";
        const generatedSource = "function used() { return 'used'; }";
        const sourceUrlFor = (name: string): string => `http://example.com/${name}.js`;
        const sourceFor = (name: string): string => `${generatedSource}\n//# sourceMappingURL=${name}.js.map`;
        const sourceMapFor = (name: string): string =>
            JSON.stringify({
                version: 3,
                sources: [`src/${name}.js`],
                sourcesContent: [generatedSource],
                names: [],
                mappings: "AAAA",
            });
        const coverageFor = (name: string): any => ({
            timestamp: 1,
            result: [
                {
                    scriptId,
                    url: sourceUrlFor(name),
                    functions: [
                        {
                            functionName: "used",
                            isBlockCoverage: false,
                            ranges: [{ startOffset: 0, endOffset: generatedSource.length, count: 1 }],
                        },
                    ],
                },
            ],
        });

        beforeEach(() => {
            // Keep production acquisition, parsing and extraction. No actual cache or network I/O is performed.
            getCachedSelectivityFileStub.resolves(null);
            setCachedSelectivityFileStub.rejects(new Error("File cache disabled"));
            const fsCacheStubs = {
                getCachedSelectivityFile: getCachedSelectivityFileStub,
                hasCachedSelectivityFile: hasCachedSelectivityFileStub,
                setCachedSelectivityFile: setCachedSelectivityFileStub,
            };
            const utils = proxyquire("src/browser/cdp/selectivity/utils", { "./fs-cache": fsCacheStubs });

            JSSelectivity = proxyquire("src/browser/cdp/selectivity/js-selectivity", {
                "./utils": { ...utils, fetchTextWithBrowserFallback: fetchTextWithBrowserFallbackStub },
                "./fs-cache": fsCacheStubs,
            }).JSSelectivity;
            cdpMock.debugger.getScriptSource
                .onFirstCall()
                .resolves({ scriptSource: sourceFor("a") })
                .onSecondCall()
                .resolves({ scriptSource: sourceFor("b") });
            fetchTextWithBrowserFallbackStub.callsFake((url: string) => {
                return Promise.resolve(sourceMapFor(url.endsWith("/a.js.map") ? "a" : "b"));
            });
            cdpMock.profiler.takePreciseCoverage.resolves(coverageFor("a"));
        });

        for (const excludeOldSource of [true, false]) {
            it(`should protect new parsed assets from an old ${
                excludeOldSource ? "excluded" : "mapped"
            } fallback`, async () => {
                let resolveSource!: (value: { scriptSource: string }) => void;
                let notifyRequested!: () => void;
                const sourceA = new Promise<{ scriptSource: string }>(resolve => {
                    resolveSource = resolve;
                });
                const sourceRequested = new Promise<void>(resolve => {
                    notifyRequested = resolve;
                });
                const mapUrlFor = (name: string): string => `http://maps.example.com/${name}.js.map`;
                cdpMock.debugger.getScriptSource.onFirstCall().callsFake(() => {
                    notifyRequested();
                    return sourceA;
                });
                if (!excludeOldSource) {
                    const assets = new Map([
                        [sourceUrlFor("b"), sourceFor("b")],
                        [mapUrlFor("b"), sourceMapFor("b")],
                    ]);
                    hasCachedSelectivityFileStub.callsFake((_type: string, key: string) =>
                        Promise.resolve(assets.has(key)),
                    );
                    getCachedSelectivityFileStub.callsFake((_type: string, key: string) =>
                        Promise.resolve(assets.get(key) ?? null),
                    );
                    setCachedSelectivityFileStub.callsFake((_type: string, key: string, value: string) => {
                        assets.set(key, value);
                        return Promise.resolve();
                    });
                }
                const jsSelectivity = new JSSelectivity(
                    cdpMock as unknown as CDP,
                    sessionId,
                    sourceRoot,
                    ({ sourceUrl }) =>
                        excludeOldSource
                            ? sourceUrl !== sourceUrlFor("a")
                            : sourceUrl.replace("example.com", "maps.example.com") + ".map",
                );

                await jsSelectivity.start();
                const snapshot = jsSelectivity.takeCoverageSnapshot();
                await sourceRequested;
                cdpMock.debugger.on
                    .getCall(0)
                    .args[1]({ scriptId, url: sourceUrlFor("b"), sourceMapURL: "b.js.map", hash: "BBB" }, sessionId);
                cdpMock.profiler.takePreciseCoverage.resolves({ timestamp: 2, result: [] });
                await jsSelectivity.takeCoverageSnapshot();
                resolveSource({ scriptSource: sourceFor("a") });
                await snapshot;
                cdpMock.profiler.takePreciseCoverage.resolves(coverageFor("b"));

                const dependencies = await jsSelectivity.stop();

                // Attribution of the old snapshot is covered by the separate snapshot fix.
                // This regression must preserve the new script's real source and map in either ordering.
                assert.include(Array.from(dependencies || []), `${sourceRoot}/src/b.js`);
                assert.callCount(cdpMock.debugger.getScriptSource, excludeOldSource ? 2 : 1);
                if (!excludeOldSource) {
                    assert.calledWith(getCachedSelectivityFileStub, sinon.match.any, mapUrlFor("b"));
                }
                assert.notCalled(parseSourceMapRangesStub);
                assert.notCalled(extractSourceFilesDepsStub);
            });
        }

        it("should reload an unhashed fallback when the first parsed hash has a different URL", async () => {
            const jsSelectivity = new JSSelectivity(cdpMock as unknown as CDP, sessionId, sourceRoot, null);

            await jsSelectivity.start();
            await jsSelectivity.takeCoverageSnapshot(); // Script a was discovered only through coverage.
            cdpMock.debugger.on
                .getCall(0)
                .args[1]({ scriptId, url: sourceUrlFor("b"), sourceMapURL: "b.js.map", hash: "BBB" }, sessionId);
            cdpMock.profiler.takePreciseCoverage.resolves(coverageFor("b"));

            const dependencies = await jsSelectivity.stop();

            assert.deepEqual(Array.from(dependencies || []).sort(), [
                `${sourceRoot}/src/a.js`,
                `${sourceRoot}/src/b.js`,
            ]);
            assert.calledTwice(cdpMock.debugger.getScriptSource);
            assert.alwaysCalledWithExactly(cdpMock.debugger.getScriptSource, sessionId, scriptId);
            assert.calledWithExactly(
                fetchTextWithBrowserFallbackStub,
                "http://example.com/a.js.map",
                cdpMock.runtime,
                sessionId,
            );
            assert.calledWithExactly(
                fetchTextWithBrowserFallbackStub,
                "http://example.com/b.js.map",
                cdpMock.runtime,
                sessionId,
            );
            assert.notCalled(parseSourceMapRangesStub);
            assert.notCalled(extractSourceFilesDepsStub);
        });

        it("should retain an unhashed fallback when parsed metadata has the same URL", async () => {
            const jsSelectivity = new JSSelectivity(cdpMock as unknown as CDP, sessionId, sourceRoot, null);

            await jsSelectivity.start();
            await jsSelectivity.takeCoverageSnapshot();
            cdpMock.debugger.on
                .getCall(0)
                .args[1]({ scriptId, url: sourceUrlFor("a"), sourceMapURL: "a.js.map", hash: "AAA" }, sessionId);

            const dependencies = await jsSelectivity.stop();

            assert.deepEqual(Array.from(dependencies || []), [`${sourceRoot}/src/a.js`]);
            assert.calledOnceWithExactly(cdpMock.debugger.getScriptSource, sessionId, scriptId);
            assert.calledOnceWithExactly(
                fetchTextWithBrowserFallbackStub,
                "http://example.com/a.js.map",
                cdpMock.runtime,
                sessionId,
            );
        });
    });

    describe("pending coverage state", () => {
        const scriptId = "pending-id";
        const generatedSource = "function used() { return 'used'; }";
        const sourceUrlFor = (name: string): string => `http://example.com/${name}.js`;
        const sourceFor = (name: string): string => `${generatedSource}\n//# sourceMappingURL=${name}.js.map`;
        const sourceMapFor = (name: string): string =>
            JSON.stringify({
                version: 3,
                sources: [`src/${name}.js`],
                sourcesContent: [generatedSource],
                names: [],
                mappings: "AAAA",
            });
        const coverageFor = (name: string): any => ({
            timestamp: 1,
            result: [
                {
                    scriptId,
                    url: sourceUrlFor(name),
                    functions: [
                        {
                            functionName: "used",
                            isBlockCoverage: false,
                            ranges: [{ startOffset: 0, endOffset: generatedSource.length, count: 1 }],
                        },
                    ],
                },
            ],
        });
        const deferred = <T>(): { promise: Promise<T>; resolve: (value: T) => void } => {
            let resolve!: (value: T) => void;
            const promise = new Promise<T>(fulfill => {
                resolve = fulfill;
            });

            return { promise, resolve };
        };

        beforeEach(() => {
            // Run the production collector, parser and extractor, with only asset/cache I/O stubbed.
            getCachedSelectivityFileStub.resolves(null);
            setCachedSelectivityFileStub.rejects(new Error("File cache disabled"));
            const fsCacheStubs = {
                getCachedSelectivityFile: getCachedSelectivityFileStub,
                hasCachedSelectivityFile: hasCachedSelectivityFileStub,
                setCachedSelectivityFile: setCachedSelectivityFileStub,
            };
            const utils = proxyquire("src/browser/cdp/selectivity/utils", { "./fs-cache": fsCacheStubs });

            JSSelectivity = proxyquire("src/browser/cdp/selectivity/js-selectivity", {
                "./utils": { ...utils, fetchTextWithBrowserFallback: fetchTextWithBrowserFallbackStub },
                "./fs-cache": fsCacheStubs,
            }).JSSelectivity;
            cdpMock.debugger.getScriptSource.resolves({ scriptSource: sourceFor("b") });
            fetchTextWithBrowserFallbackStub.callsFake((url: string) => {
                return Promise.resolve(sourceMapFor(url.endsWith("/a.js.map") ? "a" : "b"));
            });
            cdpMock.profiler.takePreciseCoverage.resolves(coverageFor("a"));
        });

        for (const method of ["takeCoverageSnapshot", "flushPage"] as const) {
            for (const laterCoverage of [false, true]) {
                it(`${method} should retain pending A when parsed B reuses its id${
                    laterCoverage ? " and union later B coverage" : " without attributing A coverage to B"
                }`, async () => {
                    const sourceA = deferred<{ scriptSource: string }>();
                    const sourceRequested = deferred<void>();
                    cdpMock.debugger.getScriptSource.onFirstCall().callsFake(() => {
                        sourceRequested.resolve();
                        return sourceA.promise;
                    });
                    const jsSelectivity = new JSSelectivity(cdpMock as unknown as CDP, sessionId, sourceRoot, null);

                    await jsSelectivity.start();
                    const scriptParsed = cdpMock.debugger.on.getCall(0).args[1];
                    scriptParsed(
                        { scriptId, url: sourceUrlFor("a"), sourceMapURL: "a.js.map", hash: "AAA" },
                        sessionId,
                    );

                    const snapshot = jsSelectivity[method]();
                    await sourceRequested.promise;
                    scriptParsed(
                        { scriptId, url: sourceUrlFor("b"), sourceMapURL: "b.js.map", hash: "BBB" },
                        sessionId,
                    );
                    sourceA.resolve({ scriptSource: sourceFor("a") });
                    await snapshot;
                    cdpMock.profiler.takePreciseCoverage.resolves(
                        laterCoverage ? coverageFor("b") : { timestamp: 2, result: [] },
                    );

                    const dependencies = await jsSelectivity.stop();

                    assert.deepEqual(
                        Array.from(dependencies || []).sort(),
                        laterCoverage
                            ? [`${sourceRoot}/src/a.js`, `${sourceRoot}/src/b.js`]
                            : [`${sourceRoot}/src/a.js`],
                    );
                    assert.notCalled(parseSourceMapRangesStub);
                    assert.notCalled(extractSourceFilesDepsStub);
                });
            }
        }

        it("should capture pending fs-cache asset URLs together with the snapshot states", async () => {
            const cacheA = deferred<boolean>();
            hasCachedSelectivityFileStub.callsFake((_type: string, url: string) => {
                return url === sourceUrlFor("a") ? cacheA.promise : Promise.resolve(true);
            });
            getCachedSelectivityFileStub.callsFake((_type: string, url: string) => {
                if (url === sourceUrlFor("a") || url === sourceUrlFor("b")) {
                    return Promise.resolve(sourceFor(url.endsWith("/a.js") ? "a" : "b"));
                }
                if (url === `${sourceUrlFor("a")}.map` || url === `${sourceUrlFor("b")}.map`) {
                    return Promise.resolve(sourceMapFor(url.endsWith("/a.js.map") ? "a" : "b"));
                }

                return Promise.resolve(null);
            });
            const jsSelectivity = new JSSelectivity(cdpMock as unknown as CDP, sessionId, sourceRoot, null);

            await jsSelectivity.start();
            const scriptParsed = cdpMock.debugger.on.getCall(0).args[1];
            scriptParsed({ scriptId, url: sourceUrlFor("a"), sourceMapURL: "a.js.map", hash: "AAA" }, sessionId);

            const snapshot = jsSelectivity.takeCoverageSnapshot();
            // The coverage response resumes before this checkpoint, while the old source cache lookup stays pending.
            await Promise.resolve();
            scriptParsed({ scriptId, url: sourceUrlFor("b"), sourceMapURL: "b.js.map", hash: "BBB" }, sessionId);
            cacheA.resolve(true);
            await snapshot;
            cdpMock.profiler.takePreciseCoverage.resolves({ timestamp: 2, result: [] });

            const dependencies = await jsSelectivity.stop();

            assert.deepEqual(Array.from(dependencies || []), [`${sourceRoot}/src/a.js`]);
            assert.calledWith(getCachedSelectivityFileStub, sinon.match.any, sourceUrlFor("a"));
            assert.calledWith(getCachedSelectivityFileStub, sinon.match.any, `${sourceUrlFor("a")}.map`);
            assert.notCalled(cdpMock.debugger.getScriptSource);
            assert.notCalled(fetchTextWithBrowserFallbackStub);
        });

        it("should still wait for pending parsed assets before resetting an empty page", async () => {
            const sourceA = deferred<{ scriptSource: string }>();
            const sourceRequested = deferred<void>();
            cdpMock.debugger.getScriptSource.onFirstCall().callsFake(() => {
                sourceRequested.resolve();
                return sourceA.promise;
            });
            cdpMock.profiler.takePreciseCoverage.resolves({ timestamp: 1, result: [] });
            const jsSelectivity = new JSSelectivity(cdpMock as unknown as CDP, sessionId, sourceRoot, null);

            await jsSelectivity.start();
            cdpMock.debugger.on
                .getCall(0)
                .args[1]({ scriptId, url: sourceUrlFor("a"), sourceMapURL: "a.js.map", hash: "AAA" }, sessionId);

            const flush = jsSelectivity.flushPage();
            await sourceRequested.promise;
            assert.notCalled(cdpMock.profiler.stopPreciseCoverage);
            assert.calledOnce(cdpMock.profiler.startPreciseCoverage);
            sourceA.resolve({ scriptSource: sourceFor("a") });
            await flush;

            assert.calledOnceWithExactly(cdpMock.profiler.stopPreciseCoverage, sessionId);
            assert.calledTwice(cdpMock.profiler.startPreciseCoverage);
            assert.deepEqual(Array.from((await jsSelectivity.stop()) || []), []);
        });

        for (const method of ["takeCoverageSnapshot", "flushPage"] as const) {
            for (const [reused, initial] of [
                [false, "empty parsed metadata"],
                [true, "empty parsed metadata"],
                [false, "a no-comment fallback"],
                [true, "a no-comment fallback"],
            ] as const) {
                it(`${method} should ${
                    reused ? "not borrow a reused id's" : "use the same script's"
                } source map parsed while waiting for another script after ${initial}`, async () => {
                    const slowId = "slow-id";
                    const slowSource = deferred<{ scriptSource: string }>();
                    const slowRequested = deferred<void>();
                    cdpMock.profiler.takePreciseCoverage.resolves({
                        timestamp: 1,
                        result: [...coverageFor("a").result, { ...coverageFor("slow").result[0], scriptId: slowId }],
                    });
                    cdpMock.debugger.getScriptSource.callsFake((_session: string, id: string) => {
                        if (id !== slowId) {
                            // No marker comment: only parsed metadata, e.g. a SourceMap header, declares the map.
                            return Promise.resolve({ scriptSource: generatedSource });
                        }
                        slowRequested.resolve();
                        return slowSource.promise;
                    });
                    fetchTextWithBrowserFallbackStub.callsFake((url: string) => {
                        return Promise.resolve(sourceMapFor(url.slice(url.lastIndexOf("/") + 1, -".js.map".length)));
                    });
                    const jsSelectivity = new JSSelectivity(cdpMock as unknown as CDP, sessionId, sourceRoot, null);

                    await jsSelectivity.start();
                    const scriptParsed = cdpMock.debugger.on.getCall(0).args[1];
                    if (initial === "empty parsed metadata") {
                        scriptParsed({ scriptId, url: sourceUrlFor("a"), sourceMapURL: "", hash: "AAA" }, sessionId);
                    } else {
                        cdpMock.profiler.takePreciseCoverage.onFirstCall().resolves(coverageFor("a"));
                        await jsSelectivity.takeCoverageSnapshot();
                    }

                    // "slow" has no parsed event: its coverage fallback requests the source after the snapshot started.
                    const snapshot = jsSelectivity[method]();
                    await slowRequested.promise;
                    const name = reused ? "b" : "a";
                    const hash = reused ? "BBB" : "AAA";
                    scriptParsed(
                        { scriptId, url: sourceUrlFor(name), sourceMapURL: `${name}.js.map`, hash },
                        sessionId,
                    );
                    slowSource.resolve({ scriptSource: sourceFor("slow") });
                    await snapshot;
                    cdpMock.profiler.takePreciseCoverage.resolves({ timestamp: 2, result: [] });

                    const dependencies = await jsSelectivity.stop();

                    assert.deepEqual(
                        Array.from(dependencies || []).sort(),
                        reused
                            ? [`${sourceRoot}/src/slow.js`]
                            : [`${sourceRoot}/src/a.js`, `${sourceRoot}/src/slow.js`],
                    );
                });
            }
        }
    });

    describe("late parsed source-map metadata", () => {
        const scriptId = "late-map";
        const sourceUrl = "http://example.com/app.js";
        const generatedSource = "function used() { return 'used'; }";
        const sourceMap = JSON.stringify({
            version: 3,
            sources: ["src/app.js"],
            sourcesContent: [generatedSource],
            names: [],
            mappings: "AAAA",
        });
        const coverage = {
            timestamp: 1,
            result: [
                {
                    scriptId,
                    url: sourceUrl,
                    functions: [
                        {
                            functionName: "used",
                            isBlockCoverage: false,
                            ranges: [{ startOffset: 0, endOffset: generatedSource.length, count: 1 }],
                        },
                    ],
                },
            ],
        };

        beforeEach(() => {
            // Keep production parsing/extraction and stub only source/map/cache I/O.
            getCachedSelectivityFileStub.resolves(null);
            setCachedSelectivityFileStub.rejects(new Error("File cache disabled"));
            const fsCacheStubs = {
                getCachedSelectivityFile: getCachedSelectivityFileStub,
                hasCachedSelectivityFile: hasCachedSelectivityFileStub,
                setCachedSelectivityFile: setCachedSelectivityFileStub,
            };
            const utils = proxyquire("src/browser/cdp/selectivity/utils", { "./fs-cache": fsCacheStubs });

            JSSelectivity = proxyquire("src/browser/cdp/selectivity/js-selectivity", {
                "./utils": { ...utils, fetchTextWithBrowserFallback: fetchTextWithBrowserFallbackStub },
                "./fs-cache": fsCacheStubs,
            }).JSSelectivity;
            cdpMock.debugger.getScriptSource.resolves({ scriptSource: generatedSource });
            fetchTextWithBrowserFallbackStub.resolves(sourceMap);
            cdpMock.profiler.takePreciseCoverage.resolves(coverage);
        });

        for (const initiallyParsed of [false, true]) {
            it(
                initiallyParsed
                    ? "should accept valid late metadata after authoritative empty parsed metadata"
                    : "should accept a late valid map after a no-comment coverage fallback",
                async () => {
                    const jsSelectivity = new JSSelectivity(cdpMock as unknown as CDP, sessionId, sourceRoot, null);

                    await jsSelectivity.start();
                    const scriptParsed = cdpMock.debugger.on.getCall(0).args[1];
                    if (initiallyParsed) {
                        scriptParsed({ scriptId, url: sourceUrl, sourceMapURL: "", hash: "AAA" }, sessionId);
                    }
                    await jsSelectivity.takeCoverageSnapshot(); // The source has no comment, so fallback resolves null.
                    assert.notCalled(fetchTextWithBrowserFallbackStub);
                    scriptParsed({ scriptId, url: sourceUrl, sourceMapURL: "app.js.map", hash: "AAA" }, sessionId);

                    const dependencies = await jsSelectivity.stop();

                    assert.deepEqual(Array.from(dependencies || []), [`${sourceRoot}/src/app.js`]);
                    assert.calledOnceWithExactly(cdpMock.debugger.getScriptSource, sessionId, scriptId);
                    assert.calledOnceWithExactly(
                        fetchTextWithBrowserFallbackStub,
                        "http://example.com/app.js.map",
                        cdpMock.runtime,
                        sessionId,
                    );
                    assert.notCalled(parseSourceMapRangesStub);
                    assert.notCalled(extractSourceFilesDepsStub);
                },
            );
        }

        it("should preserve a mapper-excluded fallback when valid parsed metadata arrives later", async () => {
            cdpMock.debugger.getScriptSource.resolves({
                scriptSource: `${generatedSource}\n//# sourceMappingURL=app.js.map`,
            });
            const jsSelectivity = new JSSelectivity(cdpMock as unknown as CDP, sessionId, sourceRoot, () => false);

            await jsSelectivity.start();
            await jsSelectivity.takeCoverageSnapshot();
            cdpMock.debugger.on
                .getCall(0)
                .args[1]({ scriptId, url: sourceUrl, sourceMapURL: "app.js.map", hash: "AAA" }, sessionId);

            const dependencies = await jsSelectivity.stop();

            assert.deepEqual(Array.from(dependencies || []), []);
            assert.calledOnceWithExactly(cdpMock.debugger.getScriptSource, sessionId, scriptId);
            assert.notCalled(fetchTextWithBrowserFallbackStub);
        });

        it("should honor mapper=false on the late parsed map after an unexcluded no-comment fallback", async () => {
            const jsSelectivity = new JSSelectivity(cdpMock as unknown as CDP, sessionId, sourceRoot, () => false);

            await jsSelectivity.start();
            await jsSelectivity.takeCoverageSnapshot();
            cdpMock.debugger.on
                .getCall(0)
                .args[1]({ scriptId, url: sourceUrl, sourceMapURL: "app.js.map", hash: "AAA" }, sessionId);

            const dependencies = await jsSelectivity.stop();

            assert.deepEqual(Array.from(dependencies || []), []);
            assert.calledOnceWithExactly(cdpMock.debugger.getScriptSource, sessionId, scriptId);
            assert.notCalled(fetchTextWithBrowserFallbackStub);
        });

        it("should not reload a no-comment source on later coverage without new parsed metadata", async () => {
            const jsSelectivity = new JSSelectivity(cdpMock as unknown as CDP, sessionId, sourceRoot, null);

            await jsSelectivity.start();
            await jsSelectivity.takeCoverageSnapshot();
            await jsSelectivity.takeCoverageSnapshot();

            const dependencies = await jsSelectivity.stop();

            assert.deepEqual(Array.from(dependencies || []), []);
            assert.calledOnceWithExactly(cdpMock.debugger.getScriptSource, sessionId, scriptId);
            assert.notCalled(fetchTextWithBrowserFallbackStub);
        });

        it("should not let an old no-comment fallback clear a reused id's newer map", async () => {
            let releaseSource!: (source: { scriptSource: string }) => void;
            let signalSourceRequested!: () => void;
            const sourceRequested = new Promise<void>(resolve => {
                signalSourceRequested = resolve;
            });
            const sourcePromise = new Promise<{ scriptSource: string }>(resolve => {
                releaseSource = resolve;
            });
            cdpMock.debugger.getScriptSource.onFirstCall().callsFake(() => {
                signalSourceRequested();
                return sourcePromise;
            });
            cdpMock.debugger.getScriptSource.onSecondCall().resolves({
                scriptSource: `${generatedSource}\n//# sourceMappingURL=next.js.map`,
            });
            const jsSelectivity = new JSSelectivity(cdpMock as unknown as CDP, sessionId, sourceRoot, null);

            await jsSelectivity.start();
            const snapshot = jsSelectivity.takeCoverageSnapshot();
            await sourceRequested;
            cdpMock.debugger.on
                .getCall(0)
                .args[1](
                    { scriptId, url: "http://example.com/next.js", sourceMapURL: "next.js.map", hash: "BBB" },
                    sessionId,
                );
            releaseSource({ scriptSource: generatedSource });
            await snapshot;
            cdpMock.profiler.takePreciseCoverage.resolves({
                ...coverage,
                result: [{ ...coverage.result[0], url: "http://example.com/next.js" }],
            });

            const dependencies = await jsSelectivity.stop();

            assert.deepEqual(Array.from(dependencies || []), [`${sourceRoot}/src/app.js`]);
            assert.calledTwice(cdpMock.debugger.getScriptSource);
            assert.calledOnceWithExactly(
                fetchTextWithBrowserFallbackStub,
                "http://example.com/next.js.map",
                cdpMock.runtime,
                sessionId,
            );
        });
    });

    describe("original source extensions", () => {
        beforeEach(() => {
            // Keep the production collector, source-map parser and coverage extractor. Only I/O is stubbed.
            const fsCacheStubs = {
                getCachedSelectivityFile: sandbox.stub().resolves(null),
                hasCachedSelectivityFile: sandbox.stub().resolves(false),
                setCachedSelectivityFile: sandbox.stub().rejects(new Error("File cache disabled")),
            };
            const utils = proxyquire("src/browser/cdp/selectivity/utils", { "./fs-cache": fsCacheStubs });

            JSSelectivity = proxyquire("src/browser/cdp/selectivity/js-selectivity", {
                "./utils": { ...utils, fetchTextWithBrowserFallback: fetchTextWithBrowserFallbackStub },
                "./fs-cache": fsCacheStubs,
            }).JSSelectivity;
        });

        const originals: Array<{ extension: string; query?: string; contents: string; supported: boolean }> = [
            ...[".js", ".jsx", ".ts", ".tsx", ".mjs", ".cjs", ".mts", ".cts"].map(extension => ({
                extension,
                contents: "export function render() { return 'used'; }",
                supported: true,
            })),
            { extension: ".vue", contents: "<template><p>used</p></template>", supported: true },
            { extension: ".svelte", contents: "<p>used</p>", supported: true },
            { extension: ".svg", contents: "<svg><title>used</title></svg>", supported: true },
            { extension: ".svg", query: "?raw", contents: "<svg><title>used</title></svg>", supported: true },
            { extension: ".css", contents: "p { color: red; }", supported: false },
            { extension: ".json", contents: '{"text":"used"}', supported: false },
        ];

        for (const { extension, contents, supported, query = "" } of originals) {
            it(`should ${supported ? "collect only executed" : "exclude"} ${extension}${query} originals`, async () => {
                const sourceUrl = "http://example.com/components.js";
                const usedCode = "function renderUsed() { return 'used'; }";
                const unusedCode = "function renderUnused() { return 'unused'; }";
                const source = `${usedCode}\n${unusedCode}`;
                const sourceMap = JSON.stringify({
                    version: 3,
                    sources: [`src/Used${extension}${query}`, `src/Unused${extension}${query}`],
                    sourcesContent: [contents, contents.replace("used", "unused")],
                    names: [],
                    mappings: "AAAA;ACAA",
                });

                cdpMock.debugger.getScriptSource.resolves({ scriptSource: source });
                fetchTextWithBrowserFallbackStub.resolves(sourceMap);
                cdpMock.profiler.takePreciseCoverage.resolves({
                    timestamp: 1,
                    result: [
                        {
                            scriptId: "components",
                            url: sourceUrl,
                            functions: [
                                {
                                    functionName: "renderUsed",
                                    isBlockCoverage: false,
                                    ranges: [{ startOffset: 0, endOffset: usedCode.length, count: 1 }],
                                },
                                {
                                    functionName: "renderUnused",
                                    isBlockCoverage: false,
                                    ranges: [{ startOffset: usedCode.length + 1, endOffset: source.length, count: 0 }],
                                },
                            ],
                        },
                    ],
                });

                const jsSelectivity = new JSSelectivity(cdpMock as unknown as CDP, sessionId, sourceRoot, null);

                await jsSelectivity.start();
                cdpMock.debugger.on
                    .getCall(0)
                    .args[1]({ scriptId: "components", url: sourceUrl, sourceMapURL: "components.js.map" }, sessionId);

                const dependencies = await jsSelectivity.stop();

                assert.deepEqual(
                    Array.from(dependencies || []),
                    supported ? [`${sourceRoot}/src/Used${extension}`] : [],
                );
                assert.notCalled(parseSourceMapRangesStub);
                assert.notCalled(extractSourceFilesDepsStub);
            });
        }
    });

    describe("stop", () => {
        it("should return empty array when drop is true", async () => {
            const jsSelectivity = new JSSelectivity(cdpMock as unknown as CDP, sessionId, sourceRoot, null);

            await jsSelectivity.start();
            const result = await jsSelectivity.stop(true);

            assert.deepEqual(Array.from(result || []).sort(), []);
            assert.calledOnce(cdpMock.debugger.off); // Remove scriptParsed event listener only
        });

        it("should process coverage and return dependencies", async () => {
            const jsSelectivity = new JSSelectivity(cdpMock as unknown as CDP, sessionId, sourceRoot, null);

            const mockCoverage = {
                timestamp: 100500,
                result: [
                    {
                        scriptId: "script-123",
                        url: "http://example.com/app.js",
                        functions: [
                            {
                                functionName: "foo",
                                isBlockCoverage: false,
                                ranges: [
                                    { startOffset: 0, endOffset: 30, count: 1 },
                                    { startOffset: 100, endOffset: 130, count: 2 },
                                ],
                            },
                        ],
                    },
                ],
            };

            cdpMock.profiler.takePreciseCoverage.resolves(mockCoverage);
            cdpMock.debugger.getScriptSource.resolves({
                scriptSource: "mock source\n//# sourceMappingURL=app.js.map",
            });
            extractSourceFilesDepsStub.returns(new Set(["src/app.js", "src/utils.js"]));

            await jsSelectivity.start();
            const result = await jsSelectivity.stop();

            assert.calledWith(cdpMock.profiler.takePreciseCoverage, sessionId);
            assert.calledWith(
                parseSourceMapRangesStub,
                "mock source\n//# sourceMappingURL=app.js.map",
                "mock source map",
                sourceRoot,
            );
            assert.calledWith(
                extractSourceFilesDepsStub,
                await parseSourceMapRangesStub.returnValues[0],
                mockCoverage.result,
                sinon.match.func,
            );

            assert.deepEqual(Array.from(result || []).sort(), ["src/app.js", "src/utils.js"]);
        });

        it("should handle scripts without URL", async () => {
            const jsSelectivity = new JSSelectivity(cdpMock as unknown as CDP, sessionId, sourceRoot, null);

            const mockCoverage = {
                timestamp: 100500,
                result: [
                    {
                        scriptId: "script-123",
                        url: "",
                        functions: [],
                    },
                    {
                        scriptId: "script-456",
                        url: "http://example.com/app.js",
                        functions: [
                            {
                                functionName: "foo",
                                isBlockCoverage: false,
                                ranges: [{ startOffset: 0, endOffset: 30, count: 1 }],
                            },
                        ],
                    },
                ],
            };

            cdpMock.profiler.takePreciseCoverage.resolves(mockCoverage);
            cdpMock.debugger.getScriptSource.resolves({
                scriptSource: "mock source\n//# sourceMappingURL=app.js.map",
            });

            await jsSelectivity.start();
            await jsSelectivity.stop();

            assert.calledOnceWith(
                extractSourceFilesDepsStub,
                await parseSourceMapRangesStub.returnValues[0],
                [mockCoverage.result[1]],
                sinon.match.func,
            );
        });

        it("should not rely on profiler.takePreciseCoverage provided URL", async () => {
            const jsSelectivity = new JSSelectivity(cdpMock as unknown as CDP, sessionId, sourceRoot, null);

            const mockCoverage = {
                timestamp: 100500,
                result: [
                    {
                        scriptId: "script-123",
                        url: "", // invalid empty url
                        functions: [
                            {
                                functionName: "foo",
                                isBlockCoverage: false,
                                ranges: [{ startOffset: 0, endOffset: 30, count: 1 }],
                            },
                        ],
                    },
                ],
            };

            cdpMock.profiler.takePreciseCoverage.resolves(mockCoverage);
            cdpMock.debugger.getScriptSource.resolves({
                scriptSource: "mock source\n//# sourceMappingURL=app.js.map",
            });

            await jsSelectivity.start();

            const scriptParsedHandler = cdpMock.debugger.on.getCall(0).args[1];

            const sourceMapURL = "data:application/json;base64,eyJ2ZXJzaW9uIjozfQ==";
            const scriptParsedEvent = {
                scriptId: "script-123",
                url: "http://example.com/app.js", // scriptParsed emitted with valid url
                sourceMapURL: sourceMapURL,
            };

            scriptParsedHandler(scriptParsedEvent, sessionId);

            await jsSelectivity.stop();

            assert.calledWith(cdpMock.debugger.getScriptSource, "test-session-id", "script-123");
            assert.calledOnceWith(hasCachedSelectivityFileStub, CacheType.Asset, "http://example.com/app.js");
            assert.calledOnceWith(getCachedSelectivityFileStub, CacheType.Asset, "http://example.com/app.js");
            assert.neverCalledWith(hasCachedSelectivityFileStub, CacheType.Asset, "");
            assert.neverCalledWith(getCachedSelectivityFileStub, CacheType.Asset, "");
            assert.neverCalledWith(setCachedSelectivityFileStub, CacheType.Asset, "");
        });

        it("should pull sources from from fs-cache", async () => {
            hasCachedSelectivityFileStub.resolves(true);
            getCachedSelectivityFileStub.resolves("source-map");
            const jsSelectivity = new JSSelectivity(cdpMock as unknown as CDP, sessionId, sourceRoot, null);

            const mockCoverage = {
                timestamp: 100500,
                result: [
                    {
                        scriptId: "script-123",
                        url: "http://example.com/app.js",
                        functions: [
                            {
                                functionName: "foo",
                                isBlockCoverage: false,
                                ranges: [{ startOffset: 0, endOffset: 30, count: 1 }],
                            },
                        ],
                    },
                ],
            };

            const sourceWithSourceMap = `
                console.log("test");
                //# sourceMappingURL=app.js.map
            `;

            cdpMock.profiler.takePreciseCoverage.resolves(mockCoverage);
            cdpMock.debugger.getScriptSource.resolves({ scriptSource: sourceWithSourceMap });

            await jsSelectivity.start();
            await jsSelectivity.stop();

            assert.calledWith(getCachedSelectivityFileStub, CacheType.Asset, "app.js.map");
            assert.neverCalledWith(fetchTextWithBrowserFallbackStub, "app.js.map");
        });

        it("should handle missing scriptParsed events by fetching source manually", async () => {
            hasCachedSelectivityFileStub.resolves(false);
            getCachedSelectivityFileStub.resolves(null);
            const jsSelectivity = new JSSelectivity(cdpMock as unknown as CDP, sessionId, sourceRoot, null);

            const mockCoverage = {
                timestamp: 100500,
                result: [
                    {
                        scriptId: "script-123",
                        url: "http://example.com/app.js",
                        functions: [
                            {
                                functionName: "foo",
                                isBlockCoverage: false,
                                ranges: [{ startOffset: 0, endOffset: 30, count: 1 }],
                            },
                        ],
                    },
                ],
            };

            const sourceWithSourceMap = `
                console.log("test");
                //# sourceMappingURL=app.js.map
            `;

            cdpMock.profiler.takePreciseCoverage.resolves(mockCoverage);
            cdpMock.debugger.getScriptSource.resolves({ scriptSource: sourceWithSourceMap });

            await jsSelectivity.start();
            await jsSelectivity.stop();

            assert.calledWith(cdpMock.debugger.getScriptSource, sessionId, "script-123");
            assert.calledWith(fetchTextWithBrowserFallbackStub, "app.js.map", cdpMock.runtime, sessionId);
        });

        it("should handle source fetch errors", async () => {
            hasCachedSelectivityFileStub.resolves(false);
            getCachedSelectivityFileStub.resolves(null);
            const jsSelectivity = new JSSelectivity(cdpMock as unknown as CDP, sessionId, sourceRoot, null);

            const mockCoverage = {
                timestamp: 100500,
                result: [
                    {
                        scriptId: "script-123",
                        url: "http://example.com/app.js",
                        functions: [
                            {
                                functionName: "foo",
                                isBlockCoverage: false,
                                ranges: [{ startOffset: 0, endOffset: 30, count: 1 }],
                            },
                        ],
                    },
                ],
            };

            const sourceError = new Error("Failed to fetch source");
            cdpMock.profiler.takePreciseCoverage.resolves(mockCoverage);
            cdpMock.debugger.getScriptSource.rejects(sourceError);

            await jsSelectivity.start();

            await assert.isRejected(
                jsSelectivity.stop(),
                "JS Selectivity: Couldn't load source code from http://example.com/app.js",
            );
        });

        it("should handle source map fetch errors", async () => {
            hasCachedSelectivityFileStub.resolves(false);
            getCachedSelectivityFileStub.resolves(null);
            const jsSelectivity = new JSSelectivity(cdpMock as unknown as CDP, sessionId, sourceRoot, null);

            const mockCoverage = {
                timestamp: 100500,
                result: [
                    {
                        scriptId: "script-123",
                        url: "http://example.com/app.js",
                        functions: [
                            {
                                functionName: "foo",
                                isBlockCoverage: false,
                                ranges: [{ startOffset: 0, endOffset: 30, count: 1 }],
                            },
                        ],
                    },
                ],
            };

            const sourceWithSourceMap = `
                console.log("test");
                //# sourceMappingURL=app.js.map
            `;

            const sourceMapError = new Error("Failed to fetch source map");
            cdpMock.profiler.takePreciseCoverage.resolves(mockCoverage);
            cdpMock.debugger.getScriptSource.resolves({ scriptSource: sourceWithSourceMap });
            fetchTextWithBrowserFallbackStub.rejects(sourceMapError);

            await jsSelectivity.start();

            await assert.isRejected(jsSelectivity.stop(), "JS Selectivity: Couldn't load source maps from app.js.map");
        });
    });

    describe("mapSourceMapUrl", () => {
        describe("scriptParsed event", () => {
            it("should skip script when mapSourceMapUrl returns falsy", async () => {
                const mapSourceMapUrl = sinon.stub().returns(false);
                const jsSelectivity = new JSSelectivity(
                    cdpMock as unknown as CDP,
                    sessionId,
                    sourceRoot,
                    mapSourceMapUrl,
                );

                await jsSelectivity.start();

                const scriptParsedHandler = cdpMock.debugger.on.getCall(0).args[1];
                scriptParsedHandler(
                    { scriptId: "script-123", url: "http://example.com/app.js", sourceMapURL: "app.js.map" },
                    sessionId,
                );

                assert.calledOnceWith(mapSourceMapUrl, {
                    type: "js",
                    sourceUrl: "http://example.com/app.js",
                    sourceMapUrl: "app.js.map",
                });
                assert.notCalled(cdpMock.debugger.getScriptSource);
                assert.notCalled(fetchTextWithBrowserFallbackStub);
            });

            it("should mark script as processed when filtered so 'getScriptSource' will not be called", async () => {
                const mapSourceMapUrl = sinon.stub().returns(false);
                const jsSelectivity = new JSSelectivity(
                    cdpMock as unknown as CDP,
                    sessionId,
                    sourceRoot,
                    mapSourceMapUrl,
                );

                await jsSelectivity.start();

                const scriptParsedHandler = cdpMock.debugger.on.getCall(0).args[1];
                scriptParsedHandler(
                    { scriptId: "script-123", url: "http://example.com/app.js", sourceMapURL: "app.js.map" },
                    sessionId,
                );

                // Coverage refers to the same script that was filtered
                cdpMock.profiler.takePreciseCoverage.resolves({
                    timestamp: 100500,
                    result: [
                        {
                            scriptId: "script-123",
                            url: "http://example.com/app.js",
                            functions: [
                                {
                                    functionName: "foo",
                                    isBlockCoverage: false,
                                    ranges: [{ startOffset: 0, endOffset: 30, count: 1 }],
                                },
                            ],
                        },
                    ],
                });

                await jsSelectivity.takeCoverageSnapshot();

                assert.notCalled(cdpMock.debugger.getScriptSource);
            });

            it("should replace source map URL when mapSourceMapUrl returns a string", async () => {
                const mapSourceMapUrl = sinon.stub().returns("http://cdn.example.com/remapped-app.js.map");
                const jsSelectivity = new JSSelectivity(
                    cdpMock as unknown as CDP,
                    sessionId,
                    sourceRoot,
                    mapSourceMapUrl,
                );

                const hasCachedSelectivityFileStubResult = Promise.resolve(false);
                const fetchTextWithBrowserFallbackStubResult = Promise.resolve("source map");
                hasCachedSelectivityFileStub.returns(hasCachedSelectivityFileStubResult);
                fetchTextWithBrowserFallbackStub.returns(fetchTextWithBrowserFallbackStubResult);

                await jsSelectivity.start();

                const scriptParsedHandler = cdpMock.debugger.on.getCall(0).args[1];
                scriptParsedHandler(
                    { scriptId: "script-123", url: "http://example.com/app.js", sourceMapURL: "app.js.map" },
                    sessionId,
                );

                await hasCachedSelectivityFileStubResult;
                await fetchTextWithBrowserFallbackStubResult;

                assert.calledWith(
                    fetchTextWithBrowserFallbackStub,
                    "http://cdn.example.com/remapped-app.js.map",
                    cdpMock.runtime,
                    sessionId,
                );
            });

            it("should pass through when mapSourceMapUrl returns true", async () => {
                const mapSourceMapUrl = sinon.stub().returns(true);
                const jsSelectivity = new JSSelectivity(
                    cdpMock as unknown as CDP,
                    sessionId,
                    sourceRoot,
                    mapSourceMapUrl,
                );

                const hasCachedSelectivityFileStubResult = Promise.resolve(false);
                const fetchTextWithBrowserFallbackStubResult = Promise.resolve("source map");
                hasCachedSelectivityFileStub.returns(hasCachedSelectivityFileStubResult);
                fetchTextWithBrowserFallbackStub.returns(fetchTextWithBrowserFallbackStubResult);

                await jsSelectivity.start();

                const scriptParsedHandler = cdpMock.debugger.on.getCall(0).args[1];
                scriptParsedHandler(
                    { scriptId: "script-123", url: "http://example.com/app.js", sourceMapURL: "app.js.map" },
                    sessionId,
                );

                await hasCachedSelectivityFileStubResult;
                await fetchTextWithBrowserFallbackStubResult;

                // Should use the original resolved URL (urlResolveStub returns second arg)
                assert.calledWith(fetchTextWithBrowserFallbackStub, "app.js.map", cdpMock.runtime, sessionId);
            });
        });

        describe("coverage fallback", () => {
            it("should skip script in fallback when mapSourceMapUrl returns falsy", async () => {
                const mapSourceMapUrl = sinon.stub().returns(false);
                const jsSelectivity = new JSSelectivity(
                    cdpMock as unknown as CDP,
                    sessionId,
                    sourceRoot,
                    mapSourceMapUrl,
                );

                const sourceWithSourceMap = `console.log("test");\n//# sourceMappingURL=app.js.map`;

                cdpMock.profiler.takePreciseCoverage.resolves({
                    timestamp: 100500,
                    result: [
                        {
                            scriptId: "script-999",
                            url: "http://example.com/app.js",
                            functions: [
                                {
                                    functionName: "foo",
                                    isBlockCoverage: false,
                                    ranges: [{ startOffset: 0, endOffset: 30, count: 1 }],
                                },
                            ],
                        },
                    ],
                });
                hasCachedSelectivityFileStub.resolves(false);
                getCachedSelectivityFileStub.resolves(null);
                cdpMock.debugger.getScriptSource.resolves({ scriptSource: sourceWithSourceMap });

                await jsSelectivity.start();
                const result = await jsSelectivity.stop();

                assert.deepEqual(Array.from(result || []), []);
            });

            it("should replace source map URL in fallback when mapSourceMapUrl returns a string", async () => {
                const mapSourceMapUrl = sinon.stub().returns("http://cdn.example.com/remapped.js.map");
                const jsSelectivity = new JSSelectivity(
                    cdpMock as unknown as CDP,
                    sessionId,
                    sourceRoot,
                    mapSourceMapUrl,
                );

                const sourceWithSourceMap = `console.log("test");\n//# sourceMappingURL=app.js.map`;

                cdpMock.profiler.takePreciseCoverage.resolves({
                    timestamp: 100500,
                    result: [
                        {
                            scriptId: "script-999",
                            url: "http://example.com/app.js",
                            functions: [
                                {
                                    functionName: "foo",
                                    isBlockCoverage: false,
                                    ranges: [{ startOffset: 0, endOffset: 30, count: 1 }],
                                },
                            ],
                        },
                    ],
                });
                hasCachedSelectivityFileStub.resolves(false);
                getCachedSelectivityFileStub.resolves(null);
                cdpMock.debugger.getScriptSource.resolves({ scriptSource: sourceWithSourceMap });
                extractSourceFilesDepsStub.returns(new Set(["src/app.js"]));

                await jsSelectivity.start();
                await jsSelectivity.stop();

                assert.calledWith(
                    fetchTextWithBrowserFallbackStub,
                    "http://cdn.example.com/remapped.js.map",
                    cdpMock.runtime,
                    sessionId,
                );
            });

            it("should recalculate source map when url is corrected and mapSourceMapUrl is set", async () => {
                const mapSourceMapUrl = sinon.stub().returns(true);
                const jsSelectivity = new JSSelectivity(
                    cdpMock as unknown as CDP,
                    sessionId,
                    sourceRoot,
                    mapSourceMapUrl,
                );

                const sourceWithSourceMap = `console.log("test");\n//# sourceMappingURL=app.js.map`;

                await jsSelectivity.start();

                const scriptParsedHandler = cdpMock.debugger.on.getCall(0).args[1];

                scriptParsedHandler(
                    { scriptId: "script-123", url: "", sourceMapURL: "" }, // Anonymous, no url specified
                    sessionId,
                );

                // Coverage with a corrected URL
                cdpMock.profiler.takePreciseCoverage.resolves({
                    timestamp: 100500,
                    result: [
                        {
                            scriptId: "script-123",
                            url: "http://example.com/app.js",
                            functions: [
                                {
                                    functionName: "foo",
                                    isBlockCoverage: false,
                                    ranges: [{ startOffset: 0, endOffset: 30, count: 1 }],
                                },
                            ],
                        },
                    ],
                });
                hasCachedSelectivityFileStub.resolves(false);
                getCachedSelectivityFileStub.resolves(null);
                cdpMock.debugger.getScriptSource.resolves({ scriptSource: sourceWithSourceMap });
                extractSourceFilesDepsStub.returns(new Set(["src/app.js"]));

                await jsSelectivity.stop();

                assert.calledWith(
                    mapSourceMapUrl,
                    sinon.match({
                        type: "js",
                        sourceUrl: "http://example.com/app.js",
                    }),
                );
            });
        });
    });
});
