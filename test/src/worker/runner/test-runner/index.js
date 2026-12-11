"use strict";

const _ = require("lodash");
const proxyquire = require("proxyquire");
const HookRunner = require("src/worker/runner/test-runner/hook-runner");
const ExecutionThread = require("src/worker/runner/test-runner/execution-thread");
const { BrowserAgent } = require("src/worker/runner/browser-agent");
const { AssertViewError } = require("src/browser/commands/assert-view/errors/assert-view-error");
const AssertViewResults = require("src/browser/commands/assert-view/assert-view-results");
const { Suite, Test } = require("src/test-reader/test-object");
const history = require("src/browser/history");
const { SAVE_HISTORY_MODE } = require("src/constants/config");
const RuntimeConfig = require("src/config/runtime-config");
const { REPL_INSTRUMENTED_FN_FLAG } = require("src/constants/repl");
const { makeConfigStub } = require("../../../../utils");
const { promiseDelay } = require("../../../../../src/utils/promise");

describe("worker/runner/test-runner", () => {
    const sandbox = sinon.createSandbox();
    let historyRunGroupStub;
    let captureFailScreenshotStub;
    let startNetworkRecorderStub;
    let requestDomSnapshotsStub;
    let TestRunner;

    const mkTest_ = (opts = {}) => {
        opts.fn = opts.fn || sinon.spy();
        const test = Test.create(opts);
        test.parent = Suite.create();

        return test;
    };

    const mkRunner_ = (opts = {}) => {
        const test = opts.test || mkTest_();
        const file = opts.file || "/default/file/path";
        const config = opts.config || makeConfigStub();
        const browserAgent = opts.browserAgent || Object.create(BrowserAgent.prototype);

        return TestRunner.create({ test, file, config, browserAgent });
    };

    const mkElement_ = proto => {
        return _.defaults(proto, {
            scrollIntoView: sandbox.stub().named("scrollIntoView").resolves(),
            getSize: sandbox.stub().named("getSize").resolves({ width: 100, height: 500 }),
            elementId: 100500,
        });
    };

    const mkActionAPI_ = () => {
        const actionStub = {};
        actionStub.move = sandbox.stub().named("move").returns(actionStub);
        actionStub.perform = sandbox.stub().named("perform").resolves();

        return actionStub;
    };

    const mkBrowser_ = ({ prototype, config, id } = {}) => {
        const actionStub = {};
        actionStub.move = sandbox.stub().named("move").returns(actionStub);
        actionStub.perform = sandbox.stub().named("perform").resolves();

        const publicAPI = _.defaults(prototype, {
            $: sandbox.stub().named("$").resolves(mkElement_()),
            execute: sandbox.stub().named("execute").resolves({ x: 0, y: 0 }),
            assertView: sandbox.stub().named("assertView").resolves(),
            moveToElement: sandbox.stub().named("moveToElement").resolves(),
            action: sandbox.stub().named("getSize").returns(mkActionAPI_()),
            switchToRepl: sandbox.stub().named("switchToRepl").resolves(),
            isW3C: true,
        });
        config = _.defaults(config, { resetCursor: true });

        const browser = {
            id,
            publicAPI,
            config,
            meta: {},
            state: {
                isBroken: false,
            },
            snapshotsPromiseRef: { current: Promise.resolve() },
        };
        browser.markAsBroken = sandbox.stub().callsFake(() => {
            browser.state.isBroken = true;

            return sandbox.stub();
        });
        return browser;
    };

    beforeEach(() => {
        historyRunGroupStub = sandbox.stub().callsFake(history.runGroup);
        captureFailScreenshotStub = sandbox.stub().resolves(null);
        startNetworkRecorderStub = sandbox.stub().resolves(null);
        requestDomSnapshotsStub = sandbox.stub().callsFake(history.requestDomSnapshots);

        TestRunner = proxyquire("src/worker/runner/test-runner", {
            "../../../browser/history": {
                runGroup: historyRunGroupStub,
                requestDomSnapshots: requestDomSnapshotsStub,
            },
            "../../../browser/cdp/selectivity": {
                startSelectivity: sandbox.stub().resolves(() => Promise.resolve()),
            },
            "../../../browser/network-interception/network-recorder": {
                NetworkRecorder: { start: startNetworkRecorderStub },
            },
            "./capture-fail-screenshot": {
                captureFailScreenshot: captureFailScreenshotStub,
            },
        });

        sandbox.stub(BrowserAgent.prototype, "getBrowser").resolves(mkBrowser_());
        sandbox.stub(BrowserAgent.prototype, "freeBrowser");
        sandbox.stub(RuntimeConfig, "getInstance").returns({ replMode: {} });

        sandbox.stub(ExecutionThread, "create").returns(Object.create(ExecutionThread.prototype));
        sandbox.stub(ExecutionThread.prototype, "run").callsFake(runnable => runnable.fn());

        sandbox.stub(HookRunner, "create").returns(Object.create(HookRunner.prototype));
        sandbox.stub(HookRunner.prototype, "hasBeforeEachHooks").returns(false);
        sandbox.stub(HookRunner.prototype, "runBeforeEachHooks").resolves();
        sandbox.stub(HookRunner.prototype, "hasAfterEachHooks").returns(false);
        sandbox.stub(HookRunner.prototype, "runAfterEachHooks").resolves();
    });

    afterEach(() => sandbox.restore());

    describe("run", () => {
        let callstackHistoryStub;

        const run_ = async (opts = {}) => {
            const test = opts.test || mkTest_();
            const runner = opts.runner || mkRunner_({ test });
            const sessionId = opts.sessionId || "default-sessionId";
            const sessionCaps = opts.sessionCaps || "default-session-caps";
            const sessionOpts = opts.sessionOpts || "default-session-opts";
            const state = opts.state || {};

            await runner.prepareBrowser({
                sessionId,
                sessionCaps,
                sessionOpts,
                cdpAvailable: opts.cdpAvailable,
                state,
            });
            return runner.run();
        };

        beforeEach(() => {
            callstackHistoryStub = {
                enter: sandbox.stub(),
                leave: sandbox.stub(),
                markError: sandbox.stub(),
                release: sandbox.stub(),
            };
        });

        it("should request browser for passed session", async () => {
            const runner = mkRunner_();
            const opts = {
                sessionId: "100500",
                sessionCaps: "some-caps",
                sessionOpts: "some-opts",
                cdpAvailable: false,
                state: {},
            };

            await run_({ runner, ...opts });

            assert.calledOnceWithExactly(BrowserAgent.prototype.getBrowser, opts);
        });

        it("should create execution thread for test", async () => {
            const test = mkTest_();

            await run_({ test });

            assert.calledOnceWith(ExecutionThread.create, sinon.match({ test }));
        });

        it("should protect test from modification in execution thread", async () => {
            ExecutionThread.create.callsFake(({ test }) => {
                test.foo = "bar";
                return Object.create(ExecutionThread.prototype);
            });

            const test = mkTest_();
            await run_({ test });

            assert.notProperty(test, "foo");
        });

        it("should create execution thread with requested browser", async () => {
            const browser = mkBrowser_();
            BrowserAgent.prototype.getBrowser.resolves(browser);

            await run_();

            assert.calledOnceWith(ExecutionThread.create, sinon.match({ browser }));
        });

        it("should create execution thread with empty testplaneCtx by default", async () => {
            await run_({});

            assert.calledOnceWith(ExecutionThread.create, sinon.match({ testplaneCtx: {} }));
        });

        it("should create execution thread with test testplaneCtx", async () => {
            const test = mkTest_();
            test.testplaneCtx = { foo: "bar" };

            await run_({ test });

            assert.calledOnceWith(ExecutionThread.create, sinon.match({ testplaneCtx: { foo: "bar" } }));
        });

        it("test testplaneCtx should be protected from modification during run", async () => {
            ExecutionThread.create.callsFake(({ test, testplaneCtx }) => {
                ExecutionThread.prototype.run.callsFake(() => {
                    testplaneCtx.baz = "qux";
                    test.testplaneCtx.baaz = "quux";
                });

                return Object.create(ExecutionThread.prototype);
            });

            const test = mkTest_();
            test.testplaneCtx = { foo: "bar" };

            await run_({ test });

            assert.deepEqual(test.testplaneCtx, { foo: "bar" });
        });

        it("test parent should be shared between runs", async () => {
            ExecutionThread.create.callsFake(({ test }) => {
                ExecutionThread.prototype.run.callsFake(() => {
                    test.parent.foo = "bar";
                });

                return Object.create(ExecutionThread.prototype);
            });

            const test = mkTest_();

            await run_({ test });

            assert.propertyVal(test.parent, "foo", "bar");
        });

        it("should create hook runner for test with execution thread", async () => {
            const executionThread = Object.create(ExecutionThread.prototype);
            ExecutionThread.create.returns(executionThread);
            const test = mkTest_();

            await run_({ test });

            assert.calledOnceWith(HookRunner.create, sinon.match(test), executionThread);
        });

        it("should run test in execution thread", async () => {
            const test = mkTest_();

            await run_({ test });

            assert.calledOnceWith(ExecutionThread.prototype.run, sinon.match(test));
        });

        it("should protect test from modification during run in execution thread", async () => {
            ExecutionThread.prototype.run.callsFake(test => (test.foo = "bar"));

            const test = mkTest_();
            await run_({ test });

            assert.notProperty(test, "foo");
        });

        describe("REPL mode", () => {
            describe("beforeTest", () => {
                it("should switch to REPL after beforeEach hooks and before test body", async () => {
                    RuntimeConfig.getInstance.returns({ replMode: { beforeTest: true } });

                    const browser = mkBrowser_();
                    BrowserAgent.prototype.getBrowser.resolves(browser);
                    HookRunner.prototype.hasBeforeEachHooks.returns(true);

                    const afterBeforeEach = sandbox.stub().named("afterBeforeEach");
                    HookRunner.prototype.runBeforeEachHooks.callsFake(async () => afterBeforeEach());

                    const test = mkTest_({ fn: sandbox.stub().named("test") });

                    await run_({ test });

                    assert.callOrder(afterBeforeEach, browser.publicAPI.switchToRepl, test.fn);
                    assert.calledTwice(ExecutionThread.prototype.run);
                    assert.notEqual(ExecutionThread.prototype.run.firstCall.args[0].fn, test.fn);
                });

                it("should not switch to REPL before instrumented test body", async () => {
                    RuntimeConfig.getInstance.returns({ replMode: { beforeTest: true } });

                    const browser = mkBrowser_();
                    BrowserAgent.prototype.getBrowser.resolves(browser);

                    const test = mkTest_({ fn: sandbox.stub() });
                    test.fn[REPL_INSTRUMENTED_FN_FLAG] = true;

                    await run_({ test });

                    assert.notCalled(browser.publicAPI.switchToRepl);
                    assert.calledOnce(ExecutionThread.prototype.run);
                    assert.calledOnce(test.fn);
                });

                it("should not switch to REPL if beforeEach hooks failed", async () => {
                    RuntimeConfig.getInstance.returns({ replMode: { beforeTest: true } });

                    const browser = mkBrowser_();
                    BrowserAgent.prototype.getBrowser.resolves(browser);
                    HookRunner.prototype.hasBeforeEachHooks.returns(true);
                    HookRunner.prototype.runBeforeEachHooks.rejects(new Error());

                    const test = mkTest_({ fn: sandbox.stub() });

                    await run_({ test }).catch(() => {});

                    assert.notCalled(browser.publicAPI.switchToRepl);
                    assert.notCalled(test.fn);
                });
            });
        });

        describe("cursor position", () => {
            describe('"resetCursor" is disabled', () => {
                let browser;
                let body;

                beforeEach(() => {
                    browser = mkBrowser_({ config: { resetCursor: false } });
                    BrowserAgent.prototype.getBrowser.resolves(browser);

                    body = mkElement_();
                    browser.publicAPI.$.withArgs("body").resolves(body);
                });

                it("should not get body element", async () => {
                    await run_();

                    assert.notCalled(browser.publicAPI.$);
                });

                it("should not scroll into body view", async () => {
                    await run_();

                    assert.notCalled(body.scrollIntoView);
                });

                it('should not move cursor to position "0,0" on body element', async () => {
                    await run_();

                    assert.notCalled(browser.publicAPI.action);
                });
            });

            describe('"resetCursor" is enabled', () => {
                let browser;
                let body;

                beforeEach(() => {
                    browser = mkBrowser_({ config: { resetCursor: true } });
                    BrowserAgent.prototype.getBrowser.resolves(browser);

                    body = mkElement_();
                    browser.publicAPI.$.withArgs("body").resolves(body);
                });

                it('should throw error if "body" does not exist on the page', async () => {
                    browser.publicAPI.$.withArgs("body").resolves(undefined);

                    await assert.isRejected(
                        run_(),
                        /There is no "body" element on the page when resetting cursor position/,
                    );
                });

                it("should get body element", async () => {
                    await run_();

                    assert.calledOnceWith(browser.publicAPI.$, "body");
                });

                it("should scroll into body view", async () => {
                    await run_();

                    assert.calledOnceWith(body.scrollIntoView);
                });

                describe("in jsonwp protocol", () => {
                    beforeEach(() => {
                        browser.publicAPI.isW3C = false;
                    });

                    it("should scroll before moving cursor", async () => {
                        await run_();

                        assert.callOrder(body.scrollIntoView, browser.publicAPI.moveToElement);
                    });

                    it('should move cursor to position "0,0"', async () => {
                        browser.publicAPI.execute.resolves({ x: 5, y: 5 });
                        body.elementId = 12345;

                        await run_();

                        assert.calledOnceWith(browser.publicAPI.moveToElement, 12345, -5, -5);
                    });

                    it("should floor coords if body element has fractional coords", async () => {
                        browser.publicAPI.execute.resolves({ x: 10.123, y: 15.899 });
                        body.elementId = 12345;

                        await run_();

                        assert.calledOnceWith(browser.publicAPI.moveToElement, 12345, -10, -15);
                    });
                });

                describe("in w3c protocol", () => {
                    beforeEach(() => {
                        browser.publicAPI.isW3C = true;
                    });

                    it("should scroll before moving cursor", async () => {
                        await run_();

                        assert.callOrder(body.scrollIntoView, browser.publicAPI.action);
                    });

                    it('should move cursor to position "0,0"', async () => {
                        const actionAPI = mkActionAPI_();
                        browser.publicAPI.action.returns(actionAPI);

                        await run_();

                        assert.calledOnceWith(browser.publicAPI.action, "pointer", {
                            parameters: { pointerType: "mouse" },
                        });
                        assert.calledOnceWith(actionAPI.move, { x: 0, y: 0 });
                        assert.calledOnce(actionAPI.perform);
                        assert.callOrder(browser.publicAPI.action, actionAPI.move, actionAPI.perform);
                    });
                });
            });
        });

        describe("getting of browser fails", () => {
            it("should be rejected", () => {
                BrowserAgent.prototype.getBrowser.rejects(new Error("foo bar"));

                return assert.isRejected(run_(), /foo bar/);
            });

            it("should extend error with testplaneCtx", async () => {
                BrowserAgent.prototype.getBrowser.rejects(new Error());

                const test = mkTest_();
                test.testplaneCtx = { foo: "bar" };

                const error = await run_({ test }).catch(e => e);

                assert.deepEqual(error.testplaneCtx, test.testplaneCtx);
            });
        });

        describe("beforeEach hooks", () => {
            it("should be called before test hook", async () => {
                await run_();

                assert.calledOnce(HookRunner.prototype.runBeforeEachHooks);
            });

            it("should wait beforeEach hooks finish before running test", async () => {
                const afterBeforeEach = sinon.spy().named("afterBeforeEach");
                HookRunner.prototype.runBeforeEachHooks.callsFake(() => promiseDelay(10).then(afterBeforeEach));
                const test = mkTest_();

                await run_({ test });

                assert.callOrder(afterBeforeEach, test.fn);
            });

            it("should not call test if beforeEach hooks failed", async () => {
                HookRunner.prototype.runBeforeEachHooks.rejects(new Error());
                const test = mkTest_();

                await run_({ test }).catch(() => {});

                assert.notCalled(test.fn);
            });

            it("should reject with beforeEach hook error", async () => {
                HookRunner.prototype.runBeforeEachHooks.rejects(new Error("foo"));

                await assert.isRejected(run_(), /foo/);
            });

            it('should log "resetCursor" in history if set', async () => {
                const browser = mkBrowser_({ config: { resetCursor: true, saveHistoryMode: SAVE_HISTORY_MODE.ALL } });
                BrowserAgent.prototype.getBrowser.resolves(browser);
                HookRunner.prototype.hasBeforeEachHooks.returns(true);

                await run_();

                assert.calledWith(historyRunGroupStub, sinon.match.any, "resetCursor", sinon.match.func);
            });

            it('should log "beforeEach" in history if beforeEach hooks exist', async () => {
                const browser = mkBrowser_({ config: { saveHistoryMode: SAVE_HISTORY_MODE.ALL } });
                BrowserAgent.prototype.getBrowser.resolves(browser);
                HookRunner.prototype.hasBeforeEachHooks.returns(true);

                await run_();

                assert.calledWith(historyRunGroupStub, sinon.match.any, "beforeEach", sinon.match.func);
            });

            it('should not log "beforeEach" in history if beforeEach hooks do not exist', async () => {
                const browser = mkBrowser_({ config: { resetCursor: false, saveHistoryMode: SAVE_HISTORY_MODE.ALL } });
                BrowserAgent.prototype.getBrowser.resolves(browser);
                HookRunner.prototype.hasBeforeEachHooks.returns(false);

                await run_();

                assert.neverCalledWith(historyRunGroupStub, sinon.match.any, "beforeEach", sinon.match.func);
            });
        });

        describe("afterEach hooks", () => {
            it("should be called if beforeEach hook failed", async () => {
                HookRunner.prototype.hasBeforeEachHooks.returns(true);
                HookRunner.prototype.hasAfterEachHooks.returns(true);
                HookRunner.prototype.runBeforeEachHooks.rejects(new Error());

                await run_().catch(() => {});

                assert.calledOnce(HookRunner.prototype.runAfterEachHooks);
            });

            it("should be called even if test failed", async () => {
                HookRunner.prototype.hasAfterEachHooks.returns(true);
                const test = mkTest_({
                    fn: sinon.stub().rejects(new Error()),
                });

                await run_({ test }).catch(() => {});

                assert.calledOnce(HookRunner.prototype.runAfterEachHooks);
            });

            it("should fail on afterEach fail", async () => {
                HookRunner.prototype.hasAfterEachHooks.returns(true);
                HookRunner.prototype.runAfterEachHooks.rejects(new Error("foo"));

                await assert.isRejected(run_(), /foo/);
            });

            it("should reject with test error if both test and afterEach hooks failed", async () => {
                const test = mkTest_({
                    fn: sinon.stub().rejects(new Error("foo")),
                });
                HookRunner.prototype.runAfterEachHooks.rejects(new Error("bar"));

                await assert.isRejected(run_({ test }), /foo/);
            });

            it('should log "afterEach" in history if afterEach hooks exist', async () => {
                const browser = mkBrowser_({ config: { saveHistoryMode: SAVE_HISTORY_MODE.ALL } });
                BrowserAgent.prototype.getBrowser.resolves(browser);
                HookRunner.prototype.hasAfterEachHooks.returns(true);

                await run_();

                assert.calledWith(historyRunGroupStub, sinon.match.any, "afterEach", sinon.match.func);
            });

            it('should not log "afterEach" in history if afterEach hooks do not exist', async () => {
                const browser = mkBrowser_({ config: { saveHistoryMode: SAVE_HISTORY_MODE.ALL } });
                BrowserAgent.prototype.getBrowser.resolves(browser);
                HookRunner.prototype.hasAfterEachHooks.returns(false);

                await run_();

                assert.neverCalledWith(historyRunGroupStub, sinon.match.any, "afterEach", sinon.match.func);
            });
        });

        describe("mark browser as broken", () => {
            describe("on browser prepare", () => {
                it("should not mark if session is not broken", async () => {
                    const config = makeConfigStub({ system: { patternsOnReject: ["FOO_BAR"] } });
                    const runner = mkRunner_({ config });
                    const browser = mkBrowser_({ config: { resetCursor: true } });
                    BrowserAgent.prototype.getBrowser.resolves(browser);
                    browser.publicAPI.$.rejects(new Error());

                    await run_({ runner }).catch(() => {});

                    assert.notCalled(browser.markAsBroken);
                });

                it("should mark if cursor resetting was failed", async () => {
                    const config = makeConfigStub({ system: { patternsOnReject: ["FOO_BAR"] } });
                    const runner = mkRunner_({ config });
                    const browser = mkBrowser_({ config: { resetCursor: true } });
                    BrowserAgent.prototype.getBrowser.resolves(browser);
                    browser.publicAPI.$.rejects(new Error("FOO_BAR"));

                    await run_({ runner }).catch(() => {});

                    assert.calledOnceWith(browser.markAsBroken, { stubBrowserCommands: true });
                });
            });

            describe('in "beforeEach" hook', () => {
                it("should not mark if session is not broken", async () => {
                    const config = makeConfigStub({ system: { patternsOnReject: ["FOO_BAR"] } });
                    const runner = mkRunner_({ config });
                    const browser = mkBrowser_();
                    BrowserAgent.prototype.getBrowser.resolves(browser);
                    HookRunner.prototype.runBeforeEachHooks.rejects(new Error());

                    await run_({ runner }).catch(() => {});

                    assert.notCalled(browser.markAsBroken);
                });

                it("should mark if session is broken", async () => {
                    const config = makeConfigStub({ system: { patternsOnReject: ["FOO_BAR"] } });
                    const runner = mkRunner_({ config });
                    const browser = mkBrowser_();
                    BrowserAgent.prototype.getBrowser.resolves(browser);
                    HookRunner.prototype.runBeforeEachHooks.rejects(new Error("FOO_BAR"));

                    await run_({ runner }).catch(() => {});

                    assert.calledOnceWith(browser.markAsBroken, { stubBrowserCommands: true });
                });
            });

            describe('in "test" execution', () => {
                it("should not mark if session is not broken", async () => {
                    const config = makeConfigStub({ system: { patternsOnReject: ["FOO_BAR"] } });
                    const test = mkTest_({ fn: sinon.stub().rejects(new Error()) });
                    const runner = mkRunner_({ config, test });
                    const browser = mkBrowser_();
                    BrowserAgent.prototype.getBrowser.resolves(browser);

                    await run_({ runner }).catch(() => {});

                    assert.notCalled(browser.markAsBroken);
                });

                it("should mark if session is broken", async () => {
                    const config = makeConfigStub({ system: { patternsOnReject: ["FOO_BAR"] } });
                    const test = mkTest_({ fn: sinon.stub().rejects(new Error("FOO_BAR")) });
                    const runner = mkRunner_({ config, test });
                    const browser = mkBrowser_();
                    BrowserAgent.prototype.getBrowser.resolves(browser);

                    await run_({ runner }).catch(() => {});

                    assert.calledOnceWith(browser.markAsBroken, { stubBrowserCommands: true });
                });
            });

            describe('in "afterEach" hook', () => {
                it("should mark if session is broken", async () => {
                    const config = makeConfigStub({ system: { patternsOnReject: ["FOO_BAR"] } });
                    const test = mkTest_({ fn: sinon.stub().resolves() });
                    const runner = mkRunner_({ config, test });
                    const browser = mkBrowser_();
                    BrowserAgent.prototype.getBrowser.resolves(browser);
                    HookRunner.prototype.hasAfterEachHooks.returns(true);
                    HookRunner.prototype.runAfterEachHooks.rejects(new Error("FOO_BAR"));

                    await run_({ runner }).catch(() => {});

                    assert.calledOnceWith(browser.markAsBroken, { stubBrowserCommands: true });
                });
            });

            describe("with assertView errors", () => {
                it("should mark if test fails with screenshot error", async () => {
                    const config = makeConfigStub({ system: { patternsOnReject: ["image comparison failed"] } });
                    const runner = mkRunner_({ config });
                    const browser = mkBrowser_();
                    BrowserAgent.prototype.getBrowser.resolves(browser);

                    const assertViewResults = AssertViewResults.create([new Error("image error")]);

                    ExecutionThread.create.callsFake(({ testplaneCtx }) => {
                        ExecutionThread.prototype.run.callsFake(() => {
                            testplaneCtx.assertViewResults = assertViewResults;
                        });

                        return Object.create(ExecutionThread.prototype);
                    });

                    await run_({ runner }).catch(() => {});

                    assert.calledOnceWith(browser.markAsBroken, { stubBrowserCommands: true });
                });
            });
        });

        describe("on success", () => {
            it("should resolve with testplaneCtx object passed to execution thread", async () => {
                ExecutionThread.create.callsFake(({ testplaneCtx }) => {
                    ExecutionThread.prototype.run.callsFake(() => (testplaneCtx.foo = "bar"));
                    return Object.create(ExecutionThread.prototype);
                });

                const result = await run_();

                assert.match(result.testplaneCtx, { foo: "bar" });
            });

            it("should extend testplaneCtx with empty assert view results", async () => {
                const result = await run_();

                assert.match(result.testplaneCtx, { assertViewResults: [] });
            });

            it("should convert assert view results to raw object", async () => {
                const assertViewResults = AssertViewResults.create([{ foo: "bar" }]);

                ExecutionThread.create.callsFake(({ testplaneCtx }) => {
                    ExecutionThread.prototype.run.callsFake(() => {
                        testplaneCtx.assertViewResults = assertViewResults;
                    });

                    return Object.create(ExecutionThread.prototype);
                });

                const result = await run_();

                assert.match(result.testplaneCtx, { assertViewResults: [{ foo: "bar" }] });
            });

            it("should fail if assert view results have fails", async () => {
                const assertViewResults = AssertViewResults.create([new Error()]);

                ExecutionThread.create.callsFake(({ testplaneCtx }) => {
                    ExecutionThread.prototype.run.callsFake(() => {
                        testplaneCtx.assertViewResults = assertViewResults;
                    });

                    return Object.create(ExecutionThread.prototype);
                });

                await assert.isRejected(run_(), AssertViewError);
            });

            it("should extend AssertViewError with screenshot on fail if capture succeeds", async () => {
                captureFailScreenshotStub.resolves({ base64: "base64", size: { width: 100, height: 200 } });

                const config = makeConfigStub({
                    takeScreenshotOnFails: { testFail: true, assertViewFail: true },
                });
                const runner = mkRunner_({ config });

                const assertViewResults = AssertViewResults.create([new Error()]);

                ExecutionThread.create.callsFake(({ testplaneCtx }) => {
                    ExecutionThread.prototype.run.callsFake(() => {
                        testplaneCtx.assertViewResults = assertViewResults;
                    });

                    return Object.create(ExecutionThread.prototype);
                });

                const error = await run_({ runner }).catch(e => e);

                assert.deepPropertyVal(error, "screenshot", { base64: "base64", size: { width: 100, height: 200 } });
            });

            it("should not extend AssertViewError with screenshot on fail if capture returns null", async () => {
                captureFailScreenshotStub.resolves(null);

                const config = makeConfigStub({
                    takeScreenshotOnFails: { testFail: true, assertViewFail: true },
                });
                const runner = mkRunner_({ config });

                const assertViewResults = AssertViewResults.create([new Error()]);

                ExecutionThread.create.callsFake(({ testplaneCtx }) => {
                    ExecutionThread.prototype.run.callsFake(() => {
                        testplaneCtx.assertViewResults = assertViewResults;
                    });

                    return Object.create(ExecutionThread.prototype);
                });

                const error = await run_({ runner }).catch(e => e);

                assert.notProperty(error, "screenshot");
            });

            it("should not capture screenshot on assertView fail if config disables it", async () => {
                const config = makeConfigStub({
                    takeScreenshotOnFails: { testFail: true, assertViewFail: false },
                });
                const runner = mkRunner_({ config });

                const assertViewResults = AssertViewResults.create([new Error()]);

                ExecutionThread.create.callsFake(({ testplaneCtx }) => {
                    ExecutionThread.prototype.run.callsFake(() => {
                        testplaneCtx.assertViewResults = assertViewResults;
                    });

                    return Object.create(ExecutionThread.prototype);
                });

                await run_({ runner }).catch(e => e);

                assert.notCalled(captureFailScreenshotStub);
            });

            it("should resolve with browser meta", async () => {
                ExecutionThread.create.callsFake(({ browser }) => {
                    ExecutionThread.prototype.run.callsFake(() => {
                        browser.meta.foo = "bar";
                    });
                    return Object.create(ExecutionThread.prototype);
                });

                const result = await run_();

                assert.match(result.meta, { foo: "bar" });
            });

            it("should release browser", async () => {
                const browser = mkBrowser_();
                BrowserAgent.prototype.getBrowser.resolves(browser);

                await run_();

                assert.calledOnceWith(BrowserAgent.prototype.freeBrowser, browser);
            });

            it("should release browser after all browser data has been used", async () => {
                ExecutionThread.create.callsFake(({ browser }) => {
                    ExecutionThread.prototype.run.callsFake(() => {
                        browser.meta.foo = "bar";
                    });
                    return Object.create(ExecutionThread.prototype);
                });

                BrowserAgent.prototype.freeBrowser.callsFake(browser => {
                    browser.meta = null;
                    browser.browserState = null;
                });

                const result = await run_();

                assert.match(result.meta, { foo: "bar" });
            });

            it(`should pass history if "saveHistory" is true`, async () => {
                const history = Symbol();
                const browser = mkBrowser_({ config: { saveHistoryMode: SAVE_HISTORY_MODE.ALL } });
                BrowserAgent.prototype.getBrowser.resolves(browser);
                callstackHistoryStub.release.returns(history);
                browser.callstackHistory = callstackHistoryStub;

                const result = await run_();

                assert.equal(result.history, history);
            });

            [SAVE_HISTORY_MODE.NONE, SAVE_HISTORY_MODE.ONLY_FAILED].forEach(saveHistoryMode => {
                it(`should not pass history if "saveHistory" is ${saveHistoryMode}`, async () => {
                    const browser = mkBrowser_({ config: { saveHistoryMode } });
                    BrowserAgent.prototype.getBrowser.resolves(browser);
                    browser.callstackHistory = callstackHistoryStub;

                    const result = await run_();

                    assert.isUndefined(result.history);
                });
            });
        });

        describe("on fail", () => {
            it("should extend error with testplaneCtx object passed to execution thread", async () => {
                ExecutionThread.create.callsFake(({ testplaneCtx }) => {
                    ExecutionThread.prototype.run.callsFake(() => {
                        testplaneCtx.foo = "bar";
                        return Promise.reject(new Error());
                    });
                    return Object.create(ExecutionThread.prototype);
                });

                const error = await run_().catch(e => e);

                assert.match(error.testplaneCtx, { foo: "bar" });
            });

            it("should extend error with testplaneCtx object passed to execution thread", async () => {
                ExecutionThread.create.callsFake(() => {
                    ExecutionThread.prototype.run.callsFake(() => {
                        return Promise.reject(new Error("new error", { cause: new Error("original error") }));
                    });
                    return Object.create(ExecutionThread.prototype);
                });

                const error = await run_().catch(e => e);

                assert.include(error.stack, "Caused by: Error: original error");
            });

            it("should extend testplaneCtx with empty assert view results", async () => {
                ExecutionThread.prototype.run.rejects(new Error());

                const error = await run_().catch(e => e);

                assert.match(error.testplaneCtx, { assertViewResults: [] });
            });

            it("should convert assert view results to raw object", async () => {
                const assertViewResults = AssertViewResults.create([{ foo: "bar" }]);

                ExecutionThread.create.callsFake(({ testplaneCtx }) => {
                    ExecutionThread.prototype.run.callsFake(() => {
                        testplaneCtx.assertViewResults = assertViewResults;
                        return Promise.reject(new Error());
                    });

                    return Object.create(ExecutionThread.prototype);
                });

                const error = await run_().catch(e => e);

                assert.match(error.testplaneCtx, { assertViewResults: [{ foo: "bar" }] });
            });

            it("should not throw AssertViewError if runtime error exist", async () => {
                const assertViewResults = AssertViewResults.create([new Error()]);

                ExecutionThread.create.callsFake(({ testplaneCtx }) => {
                    ExecutionThread.prototype.run.callsFake(() => {
                        testplaneCtx.assertViewResults = assertViewResults;
                        return Promise.reject(new Error("runtime error"));
                    });

                    return Object.create(ExecutionThread.prototype);
                });

                await assert.isRejected(run_(), "runtime error");
            });

            it("should extend error with browser meta", async () => {
                ExecutionThread.create.callsFake(({ browser }) => {
                    ExecutionThread.prototype.run.callsFake(() => {
                        browser.meta.foo = "bar";

                        return Promise.reject(new Error());
                    });

                    return Object.create(ExecutionThread.prototype);
                });

                const error = await run_().catch(e => e);

                assert.match(error.meta, { foo: "bar" });
            });

            it("should release browser", async () => {
                const browser = mkBrowser_();
                BrowserAgent.prototype.getBrowser.resolves(browser);

                ExecutionThread.prototype.run.rejects(new Error());

                await run_().catch(e => e);

                assert.calledOnceWith(BrowserAgent.prototype.freeBrowser, browser);
            });

            [SAVE_HISTORY_MODE.ONLY_FAILED, SAVE_HISTORY_MODE.ALL].forEach(saveHistoryMode => {
                it(`should pass history if "saveHistory" is ${saveHistoryMode}`, async () => {
                    const history = Symbol();
                    const browser = mkBrowser_({ config: { saveHistoryMode } });
                    BrowserAgent.prototype.getBrowser.resolves(browser);
                    HookRunner.prototype.hasAfterEachHooks.returns(true);
                    HookRunner.prototype.runAfterEachHooks.rejects(new Error());
                    callstackHistoryStub.release.returns(history);
                    browser.callstackHistory = callstackHistoryStub;

                    await run_().catch(err => {
                        assert.equal(err.history, history);
                    });
                });
            });

            it(`should not pass history if "saveHistory" is not set`, async () => {
                const history = Symbol();
                const browser = mkBrowser_({ config: { saveHistoryMode: SAVE_HISTORY_MODE.NONE } });
                BrowserAgent.prototype.getBrowser.resolves(browser);
                HookRunner.prototype.hasAfterEachHooks.returns(true);
                HookRunner.prototype.runAfterEachHooks.rejects(new Error());
                callstackHistoryStub.release.returns(history);
                browser.callstackHistory = callstackHistoryStub;

                await run_().catch(err => {
                    assert.isUndefined(err.history);
                });
            });
        });

        describe("network recording integration", () => {
            let originalSend;

            beforeEach(() => {
                originalSend = process.send;
                process.send = sandbox.stub();
            });

            afterEach(() => {
                if (originalSend === undefined) {
                    delete process.send;
                } else {
                    process.send = originalSend;
                }
            });

            it("should collect DOM snapshots without creating a network monitor when network is disabled", async () => {
                const snapshots = [{ type: 4, timestamp: 100, data: { width: 800, height: 600 } }];
                const snapshotHistory = proxyquire("src/browser/history", {
                    "./rrweb": { installRrwebAndCollectEvents: sandbox.stub().resolves(snapshots) },
                });
                requestDomSnapshotsStub.callsFake(snapshotHistory.requestDomSnapshots);
                const getCdp = sandbox.stub().rejects(new Error("CDP must not be accessed"));
                const browser = mkBrowser_({
                    // eslint-disable-next-line camelcase
                    prototype: { unstable_getCdp: getCdp },
                });
                browser.callstackHistory = callstackHistoryStub;
                BrowserAgent.prototype.getBrowser.resolves(browser);
                const config = makeConfigStub({
                    timeTravel: { mode: "on", network: { enabled: false, maxBodySizeBytes: 1024 } },
                });
                const test = mkTest_();
                await run_({ runner: mkRunner_({ test, config }) });

                assert.notCalled(startNetworkRecorderStub);
                assert.notCalled(getCdp);
                assert.calledOnceWithExactly(process.send, {
                    event: "domSnapshots",
                    context: { testPath: test.titlePath(), browserId: test.browserId },
                    data: { rrwebSnapshots: snapshots },
                });
            });

            it("should send collected requests even when the test fails", async () => {
                const requests = [{ url: "https://example.com" }];
                const stop = sandbox.stub().resolves();
                const snapshot = sandbox.stub().returns(requests);
                const dispose = sandbox.stub().resolves();
                startNetworkRecorderStub.resolves({ stop, snapshot, [Symbol.asyncDispose]: dispose });
                ExecutionThread.prototype.run.rejects(new Error("test failed"));
                const test = mkTest_();
                const config = makeConfigStub({
                    timeTravel: { mode: "on", network: { enabled: true, maxBodySizeBytes: 1024 } },
                });

                const result = run_({ runner: mkRunner_({ test, config }) });

                await assert.isRejected(result, /test failed/);
                assert.calledWithExactly(startNetworkRecorderStub, sinon.match.object, { maxBodySizeBytes: 1024 });
                assert.callOrder(stop, snapshot, process.send, dispose, BrowserAgent.prototype.freeBrowser);
                assert.calledOnceWithExactly(process.send, {
                    event: "networkRequests",
                    context: { testPath: test.titlePath(), browserId: test.browserId },
                    data: { requests },
                });
            });
        });

        describe("selectivity integration", () => {
            let startSelectivityStub, stopSelectivityStub;

            beforeEach(() => {
                stopSelectivityStub = sandbox.stub().resolves();
                startSelectivityStub = sandbox.stub().resolves(stopSelectivityStub);

                TestRunner = proxyquire("src/worker/runner/test-runner", {
                    "../../../browser/history": {
                        runGroup: historyRunGroupStub,
                    },
                    "../../../browser/cdp/selectivity": {
                        startSelectivity: startSelectivityStub,
                    },
                });
            });

            it("should call startSelectivity with browser", async () => {
                const browser = mkBrowser_();
                BrowserAgent.prototype.getBrowser.resolves(browser);

                await run_();

                assert.calledOnceWith(startSelectivityStub, browser);
            });

            it("should call stopSelectivity with test and no error flag when no error", async () => {
                const test = mkTest_();
                const browser = mkBrowser_();
                BrowserAgent.prototype.getBrowser.resolves(browser);

                await run_({ test });

                assert.calledOnce(stopSelectivityStub);
                assert.calledWith(stopSelectivityStub, sinon.match.object, false);
            });

            it("should call stopSelectivity with test and failure flag when error occurs", async () => {
                const test = mkTest_({ fn: sinon.stub().rejects(new Error("test error")) });
                const browser = mkBrowser_();
                BrowserAgent.prototype.getBrowser.resolves(browser);

                await run_({ test }).catch(() => {});

                assert.calledOnce(stopSelectivityStub);
                assert.calledWith(stopSelectivityStub, sinon.match.object, true);
            });

            it("should propagate stopSelectivity errors", async () => {
                stopSelectivityStub.rejects(new Error("stop selectivity error"));

                await assert.isRejected(run_(), /stop selectivity error/);
            });
        });
    });

    describe("isLastTestFailed flag initialization", () => {
        it("should automatically reset isLastTestFailed flag when creating browser", async () => {
            const browser = mkBrowser_();
            browser.state.isLastTestFailed = false;
            BrowserAgent.prototype.getBrowser.resolves(browser);

            const runner = mkRunner_();
            await runner.prepareToRun({
                sessionId: "session-id",
                sessionCaps: {},
                sessionOpts: {},
                state: { isLastTestFailed: true },
            });

            assert.strictEqual(browser.state.isLastTestFailed, false);
        });
    });

    describe("snapshots collection timeout", () => {
        let clock;
        let TimeTravelTestRunner;

        const run_ = async ({ snapshotsPromise = new Promise(() => {}), test = mkTest_() } = {}) => {
            const browser = mkBrowser_();
            browser.snapshotsPromiseRef = { current: snapshotsPromise };
            BrowserAgent.prototype.getBrowser.resolves(browser);

            const runner = TimeTravelTestRunner.create({
                test,
                file: "/default/file/path",
                config: makeConfigStub(),
                browserAgent: Object.create(BrowserAgent.prototype),
            });

            await runner.prepareBrowser({ sessionId: "session-id", sessionCaps: {}, sessionOpts: {}, state: {} });
            return { runPromise: runner.run(), browser };
        };

        beforeEach(() => {
            clock = sinon.useFakeTimers();

            TimeTravelTestRunner = proxyquire("src/worker/runner/test-runner", {
                "../../../browser/history": {
                    runGroup: historyRunGroupStub,
                    requestDomSnapshots: sandbox.stub(),
                    cleanupDomSnapshots: sandbox.stub().resolves(),
                },
                "../../../browser/cdp/selectivity": {
                    startSelectivity: sandbox.stub().resolves(() => Promise.resolve()),
                },
                "./capture-fail-screenshot": {
                    captureFailScreenshot: captureFailScreenshotStub,
                },
            });
        });

        afterEach(() => {
            clock.restore();
        });

        ["successful collection", "collection error", "test error"].forEach(scenario => {
            it(`should cancel the snapshots timeout after ${scenario}`, async () => {
                sandbox.stub(console, "error");
                sandbox.stub(console, "log");
                const error = new Error("some error");
                const snapshotsPromise = scenario === "collection error" ? Promise.reject(error) : Promise.resolve();
                const test = mkTest_({
                    fn: scenario === "test error" ? sandbox.stub().rejects(error) : sandbox.stub(),
                });

                const { runPromise, browser } = await run_({ snapshotsPromise, test });
                if (scenario === "test error") {
                    await assert.isRejected(runPromise, error);
                } else {
                    await runPromise;
                }

                assert.equal(clock.countTimers(), 0);
                await clock.tickAsync(10000);
                assert.notCalled(browser.markAsBroken);
                assert.notCalled(console.log);
                if (scenario === "collection error") {
                    assert.calledOnceWith(console.error, error.message);
                } else {
                    assert.notCalled(console.error);
                }
            });
        });

        it("should log warning after 2 seconds if snapshots collection is slow and log error after 10 seconds timeout", async () => {
            sandbox.stub(console, "error");
            sandbox.stub(console, "log");

            const { runPromise, browser } = await run_();
            await clock.tickAsync(9999);
            assert.notCalled(browser.markAsBroken);
            assert.notCalled(console.error);
            await clock.tickAsync(1);
            await runPromise;

            assert.calledWith(console.log, "Collecting Time Travel snapshots takes longer than expected. Waiting...");
            assert.calledWith(console.error, "Collecting Time Travel snapshots timed out after 10000ms");
            assert.calledOnceWith(browser.markAsBroken, { stubBrowserCommands: true });
        });
    });
});
