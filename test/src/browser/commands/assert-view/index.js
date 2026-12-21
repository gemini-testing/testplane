"use strict";

const { EventEmitter } = require("events");
const _ = require("lodash");
const fs = require("fs-extra");
const webdriverio = require("@testplane/webdriverio");
const { Image } = require("src/image");
const verticalDrift = require("src/browser/commands/assert-view/vertical-drift");
const mlDiff = require("src/ml-diff");
const { ElementsScreenShooter } = require("src/browser/screen-shooter/elements-screen-shooter");
const { ViewportScreenShooter } = require("src/browser/screen-shooter/viewport-screen-shooter");
const temp = require("src/temp");
const validator = require("png-validator");
const { AssertViewError } = require("src/browser/commands/assert-view/errors/assert-view-error");
const { ImageDiffError } = require("src/browser/commands/assert-view/errors/image-diff-error");
const { NoRefImageError } = require("src/browser/commands/assert-view/errors/no-ref-image-error");
const RuntimeConfig = require("src/config/runtime-config");
const updateRefs = require("src/browser/commands/assert-view/capture-processors/update-refs");
const { mkExistingBrowser_: mkBrowser_, mkSessionStub_ } = require("../../utils");
const { InvalidRefImageError } = require("src/browser/commands/assert-view/errors/invalid-ref-image-error");
const proxyquire = require("proxyquire");

describe("assertView command", () => {
    const sandbox = sinon.createSandbox();
    sandbox.leakThreshold = 200;
    let ExistingBrowser;

    const assertViewBrowser = async (browser, state = "plain", selector = ".selector", opts = {}) => {
        return browser.publicAPI.assertView(state, selector, opts);
    };

    const assertViewElement = async (browser, state = "plain", selector = ".selector", opts = {}) => {
        const element = await browser.publicAPI.$(selector);
        return element.assertView(state, opts);
    };

    const mkConfig_ = (opts = {}) => {
        return Object.assign(
            {
                getScreenshotPath: () => "/some/path",
                system: {
                    diffColor: "#ffffff",
                    tempOpts: {},
                },
            },
            opts,
        );
    };

    const stubImage_ = (opts = {}) => {
        opts = _.defaults(opts, {
            size: { width: 100500, height: 500100 },
        });

        return {
            toPngBuffer: sandbox.stub().resolves("defaultPngBuffer"),
            save: sandbox.stub().named("save"),
            getSize: sandbox.stub().named("getSize").returns(opts.size),
        };
    };

    const stubBrowser_ = config => {
        const browser = mkBrowser_(config, undefined, ExistingBrowser);
        sandbox.stub(browser, "emitter").get(() => new EventEmitter());

        return browser;
    };

    const initBrowser_ = ({ browser = stubBrowser_(), session = mkSessionStub_() } = {}) => {
        session.executionContext = { testplaneCtx: {}, ctx: {} };
        sandbox.stub(webdriverio, "attach").resolves(session);

        return browser.init({ sessionId: session.sessionId, sessionCaps: session.capabilities });
    };

    beforeEach(() => {
        ExistingBrowser = proxyquire("src/browser/existing-browser", {
            "./client-bridge": {
                build: sinon.stub().resolves(),
            },
        }).ExistingBrowser;

        sandbox.stub(Image, "create").returns(Object.create(Image.prototype));
        sandbox.stub(Image, "compare").resolves({ diffImage: { createBuffer: sandbox.stub() } });
        sandbox.stub(Image.prototype, "getSize");

        sandbox.stub(fs, "readFileSync");
        sandbox.stub(verticalDrift, "tryAlign").resolves();
        sandbox.stub(validator, "pngValidator").returns(true);
        sandbox.stub(fs, "readFile");
        sandbox.stub(fs, "existsSync").returns(true);
        sandbox.stub(fs, "outputFile").resolves();

        sandbox.stub(temp, "path");
        sandbox.stub(temp, "attach");

        sandbox.stub(RuntimeConfig, "getInstance").returns({ tempOpts: {} });

        sandbox.spy(ElementsScreenShooter, "create");
        sandbox.spy(ViewportScreenShooter, "create");

        sandbox.stub(ElementsScreenShooter.prototype, "capture").resolves({
            image: stubImage_(),
            meta: {},
        });
        sandbox.stub(ViewportScreenShooter.prototype, "capture").resolves({
            image: stubImage_(),
            meta: { canHaveCaret: false, pixelRatio: 1 },
        });

        sandbox.stub(updateRefs, "handleNoRefImage").resolves();
        sandbox.stub(updateRefs, "handleImageDiff").resolves();

        sandbox.stub(process, "cwd").returns("/ref/cwd");
    });

    afterEach(() => {
        sandbox.restore();
        // The shared session helpers create their command spies on Sinon's default sandbox.
        sinon.restore();
    });

    it("should save InvalidRefImageError to assertViewResults", async () => {
        const constructorStub = sandbox.stub().returns(Object.create(InvalidRefImageError.prototype));
        sandbox.stub(InvalidRefImageError, "constructor").callsFake(constructorStub);

        fs.readFile.withArgs("/ref/invalid").resolves("invalidPngBuffer");
        validator.pngValidator.withArgs("invalidPngBuffer").throws();
        const browser = await initBrowser_({ browser: stubBrowser_({ getScreenshotPath: () => "/ref/invalid" }) });

        await browser.publicAPI.assertView("plain", ".selector");

        const [error] = browser.publicAPI.executionContext.testplaneCtx.assertViewResults.get();
        assert.instanceOf(error, InvalidRefImageError);
        assert.equal(error.stateName, "plain");
        assert.equal(error.refImg.path, "/ref/invalid");
    });

    it("should wait for all selectors to exist", async () => {
        const browser = await initBrowser_();
        const element = await browser.publicAPI.$(".selector");

        await browser.publicAPI.assertView("plain", [".selector1", ".selector2"]);

        assert.calledWith(browser.publicAPI.$, ".selector1");
        assert.calledWith(browser.publicAPI.$, ".selector2");
        assert.calledTwice(element.waitForExist);
    });

    it("should wait for element to exist", async () => {
        const browser = await initBrowser_();
        const element = await browser.publicAPI.$(".selector");

        await element.assertView("plain");

        assert.calledOnce(element.waitForExist);
        assert.calledOnceWith(ElementsScreenShooter.prototype.capture, element);
    });

    it("should fail on duplicate name of the state on mixed scopes", async () => {
        const browser = await initBrowser_();

        await browser.publicAPI.assertView("plain");

        try {
            const elem = await browser.publicAPI.$(".selector");
            await elem.assertView("plain");
        } catch (e) {
            assert.instanceOf(e, AssertViewError);
            assert.equal(e.message, 'duplicate name for "plain" state');
        }
    });

    it("should prepare screenshot for several selectors on browser scope", async () => {
        const browser = await initBrowser_();

        await browser.publicAPI.assertView("plain", [".selector1", ".selector2"]);

        assert.calledOnceWith(ElementsScreenShooter.prototype.capture, [".selector1", ".selector2"]);
    });

    it("rejects a retired ML mode before capturing a screenshot", async () => {
        const browser = await initBrowser_();

        await assert.isRejected(
            browser.publicAPI.assertView("plain", { useMlDiffModel: "relaxed" }),
            /Unsupported useMlDiffModel/,
        );
        assert.notCalled(ViewportScreenShooter.prototype.capture);
    });

    it("should screenshot the viewport if selector is not provided", async () => {
        const browser = await initBrowser_();

        await browser.publicAPI.assertView("plain");

        assert.notCalled(ElementsScreenShooter.prototype.capture);
        assert.calledOnceWith(ViewportScreenShooter.prototype.capture, sinon.match({ screenshotDelay: 0 }));
    });

    it("should lazily create viewport screen shooter with current browser properties", async () => {
        const session = mkSessionStub_();
        session.requestedCapabilities = {
            "goog:chromeOptions": {
                mobileEmulation: { deviceMetrics: { pixelRatio: 3 } },
            },
        };
        const browser = await initBrowser_({ session });

        sandbox.stub(browser, "needsCompatLib").get(() => true);

        assert.notCalled(ElementsScreenShooter.create);
        assert.notCalled(ViewportScreenShooter.create);

        await browser.publicAPI.assertView("plain");

        assert.notCalled(ElementsScreenShooter.create);
        assert.calledOnceWithMatch(ViewportScreenShooter.create, {
            camera: browser.camera,
            browser: browser.publicAPI,
            browserProperties: sinon.match({
                isWebdriverProtocol: true,
                shouldUsePixelRatio: true,
                needsCompatLib: true,
                isHeadless: false,
                isPixelRatioEmulated: true,
                estimatedPixelRatioFromCapabilities: 3,
            }),
        });
    });

    it("should recognize pixel ratio emulation without an explicit ratio", async () => {
        const session = mkSessionStub_();
        session.requestedCapabilities = {
            "goog:chromeOptions": {
                mobileEmulation: { deviceName: "Pixel 7" },
            },
        };
        const browser = await initBrowser_({ session });

        await browser.publicAPI.assertView("plain");

        assert.calledOnceWithMatch(ViewportScreenShooter.create, {
            browserProperties: sinon.match({
                isPixelRatioEmulated: true,
                estimatedPixelRatioFromCapabilities: undefined,
            }),
        });
    });

    it("should add custom options if selector is not provided", async () => {
        const browser = await initBrowser_();

        await browser.publicAPI.assertView("plain", {
            disableAnimation: false,
        });

        assert.notCalled(ElementsScreenShooter.prototype.capture);
        assert.calledOnceWith(
            ViewportScreenShooter.prototype.capture,
            sinon.match({
                disableAnimation: false,
                screenshotDelay: 0,
            }),
        );
    });

    [
        { scope: "browser", fn: assertViewBrowser },
        { scope: "element", fn: assertViewElement },
    ].forEach(({ scope, fn }) => {
        describe(`${scope} scope`, () => {
            describe("prepare screenshot", () => {
                it("should fail on duplicate name of the state", async () => {
                    const browser = await initBrowser_();

                    await browser.publicAPI.assertView("plain");

                    try {
                        const elem = await browser.publicAPI.$(".selector");
                        await elem.assertView("plain");
                    } catch (e) {
                        assert.instanceOf(e, AssertViewError);
                        assert.equal(e.message, 'duplicate name for "plain" state');
                    }
                });

                it("should prepare screenshot for one selector", async () => {
                    const browser = await initBrowser_();

                    await fn(browser, "plain", ".selector");

                    const expectedTarget = scope === "browser" ? ".selector" : await browser.publicAPI.$(".selector");
                    assert.calledOnceWith(ElementsScreenShooter.prototype.capture, expectedTarget);
                });

                describe("should pass ignore elements to ScreenShooter", () => {
                    [
                        {
                            name: "array",
                            ignoreElements: [".foo", "#bar"],
                        },
                        {
                            name: "string",
                            ignoreElements: ".foo .bar",
                        },
                    ].forEach(({ name, ignoreElements }) => {
                        it(`passed as ${name} using "assertView" options`, async () => {
                            const browser = await initBrowser_();

                            await fn(browser, null, null, { ignoreElements });

                            if (scope === "browser") {
                                assert.calledOnceWith(
                                    ViewportScreenShooter.prototype.capture,
                                    sinon.match({ ignoreElements }),
                                );
                            } else {
                                assert.calledOnceWith(
                                    ElementsScreenShooter.prototype.capture,
                                    sinon.match.any,
                                    sinon.match({ ignoreElements }),
                                );
                            }
                        });
                    });

                    it('from config option "assertViewOpts"', async () => {
                        const config = mkConfig_({ assertViewOpts: { ignoreElements: ["foo", "bar"] } });
                        const browser = await initBrowser_({ browser: stubBrowser_(config) });

                        await fn(browser);

                        assert.calledOnceWith(
                            ElementsScreenShooter.prototype.capture,
                            sinon.match.any,
                            sinon.match({ ignoreElements: ["foo", "bar"] }),
                        );
                    });

                    it('from "assertView" even if it is set in "assertViewOpts"', async () => {
                        const config = mkConfig_({ assertViewOpts: { ignoreElements: ["foo", "bar"] } });
                        const browser = await initBrowser_({ browser: stubBrowser_(config) });

                        await fn(browser, null, null, { ignoreElements: ["baz", "qux"] });

                        if (scope === "browser") {
                            assert.calledOnceWith(
                                ViewportScreenShooter.prototype.capture,
                                sinon.match({ ignoreElements: ["baz", "qux"] }),
                            );
                        } else {
                            assert.calledOnceWith(
                                ElementsScreenShooter.prototype.capture,
                                sinon.match.any,
                                sinon.match({ ignoreElements: ["baz", "qux"] }),
                            );
                        }
                    });
                });

                ["allowViewportOverflow", "captureElementFromTop"].forEach(option => {
                    describe(`should pass "${option}" option to ScreenShooter`, () => {
                        let browser;

                        beforeEach(async () => {
                            const config = mkConfig_({ assertViewOpts: { [option]: false } });
                            browser = await initBrowser_({ browser: stubBrowser_(config) });
                        });

                        it('from config option "assertViewOpts"', async () => {
                            await fn(browser);

                            assert.calledOnceWith(
                                ElementsScreenShooter.prototype.capture,
                                sinon.match.any,
                                sinon.match({ [option]: false }),
                            );
                        });

                        it('from "assertView" command even if it is set in "assertViewOpts"', async () => {
                            await fn(browser, null, "selector", { [option]: true });

                            assert.calledOnceWith(
                                ElementsScreenShooter.prototype.capture,
                                sinon.match.any,
                                sinon.match({ [option]: true }),
                            );
                        });
                    });
                });

                describe('should pass "selectorToScroll" option to ScreenShooter', () => {
                    let browser;

                    beforeEach(async () => {
                        const config = mkConfig_({ assertViewOpts: { selectorToScroll: ".selector-1" } });
                        browser = await initBrowser_({ browser: stubBrowser_(config) });
                    });

                    it('from config option "assertViewOpts"', async () => {
                        await fn(browser);

                        assert.calledOnceWith(
                            ElementsScreenShooter.prototype.capture,
                            sinon.match.any,
                            sinon.match({ selectorToScroll: ".selector-1" }),
                        );
                    });

                    it('from "assertView" command even if it is set in "assertViewOpts"', async () => {
                        await fn(browser, null, null, { selectorToScroll: ".selector-2" });

                        if (scope === "browser") {
                            assert.calledOnceWith(
                                ViewportScreenShooter.prototype.capture,
                                sinon.match({ selectorToScroll: ".selector-2" }),
                            );
                        } else {
                            assert.calledOnceWith(
                                ElementsScreenShooter.prototype.capture,
                                sinon.match.any,
                                sinon.match({ selectorToScroll: ".selector-2" }),
                            );
                        }
                    });
                });
            });

            describe("take screenshot", () => {
                it("should lazily create an instance of elements screen shooter", async () => {
                    const browser = await initBrowser_();

                    sandbox.stub(browser, "needsCompatLib").get(() => true);

                    assert.notCalled(ElementsScreenShooter.create);
                    assert.notCalled(ViewportScreenShooter.create);

                    await fn(browser);

                    assert.calledOnceWithMatch(ElementsScreenShooter.create, {
                        camera: browser.camera,
                        browser: browser.publicAPI,
                        browserProperties: sinon.match({
                            isWebdriverProtocol: true,
                            shouldUsePixelRatio: true,
                            needsCompatLib: true,
                        }),
                    });
                    assert.notCalled(ViewportScreenShooter.create);
                });

                it("should capture a screenshot image", async () => {
                    const browser = await initBrowser_();

                    await fn(browser);

                    const expectedTarget = scope === "browser" ? ".selector" : await browser.publicAPI.$(".selector");
                    assert.calledOnceWith(ElementsScreenShooter.prototype.capture, expectedTarget, sinon.match.object);
                });

                it("should save a captured screenshot", async () => {
                    temp.path.returns("/curr/path");

                    const browser = await initBrowser_();
                    const image = stubImage_();

                    ElementsScreenShooter.prototype.capture.resolves({ image, meta: {} });
                    image.toPngBuffer.resolves("currPngBuffer");

                    await fn(browser);

                    assert.calledOnceWith(fs.outputFile, "/curr/path", "currPngBuffer");
                });

                [
                    { option: "allowViewportOverflow", configValue: false, passedValue: true },
                    { option: "selectorToScroll", configValue: ".selector-1", passedValue: ".selector-2" },
                ].forEach(({ option, configValue, passedValue }) => {
                    describe(`should capture screenshot with "${option}" option`, () => {
                        let browser;

                        beforeEach(async () => {
                            const config = mkConfig_({ assertViewOpts: { [option]: configValue } });
                            browser = await initBrowser_({ browser: stubBrowser_(config) });
                        });

                        it('from config option "assertViewOpts"', async () => {
                            await fn(browser);

                            assert.calledWithMatch(ElementsScreenShooter.prototype.capture, sinon.match.any, {
                                [option]: configValue,
                            });
                        });

                        it('from "assertView" command even if it is set in "assertViewOpts"', async () => {
                            await fn(browser, null, null, { [option]: passedValue });

                            if (scope === "browser") {
                                assert.calledWithMatch(ViewportScreenShooter.prototype.capture, {
                                    [option]: passedValue,
                                });
                            } else {
                                assert.calledWithMatch(
                                    ElementsScreenShooter.prototype.capture,
                                    sinon.match.any,
                                    sinon.match({ [option]: passedValue }),
                                );
                            }
                        });
                    });
                });

                ["compositeImage", "screenshotDelay"].forEach(option => {
                    describe(`should capture screenshot with "${option}" option`, () => {
                        it(`from config option "${option}"`, async () => {
                            const config = mkConfig_({ [option]: "value-1" });
                            const browser = await initBrowser_({ browser: stubBrowser_(config) });

                            await fn(browser);

                            assert.calledWithMatch(ElementsScreenShooter.prototype.capture, sinon.match.any, {
                                [option]: "value-1",
                            });
                        });

                        it(`from config option "assertViewOpts" even if it is set in "${option}"`, async () => {
                            const config = mkConfig_({
                                [option]: "value-1",
                                assertViewOpts: {
                                    [option]: "value-2",
                                },
                            });
                            const browser = await initBrowser_({ browser: stubBrowser_(config) });

                            await fn(browser);

                            assert.calledWithMatch(ElementsScreenShooter.prototype.capture, sinon.match.any, {
                                [option]: "value-2",
                            });
                        });

                        it(`from "assertView" command even if it is set in "assertViewOpts" and "${option}"`, async () => {
                            const config = mkConfig_({
                                [option]: "value-1",
                                assertViewOpts: {
                                    [option]: "value-2",
                                },
                            });
                            const browser = await initBrowser_({ browser: stubBrowser_(config) });

                            await fn(browser, null, "selector", { [option]: "value-3" });

                            assert.calledWithMatch(ElementsScreenShooter.prototype.capture, sinon.match.any, {
                                [option]: "value-3",
                            });
                        });
                    });
                });
            });

            it("should not save current image if reference is already exists", async () => {
                const browser = await initBrowser_({ browser: stubBrowser_({ getScreenshotPath: () => "/ref/path" }) });
                const image = stubImage_();
                fs.existsSync.withArgs("/ref/path").returns(true);
                ElementsScreenShooter.prototype.capture.resolves({ image, meta: {} });

                await fn(browser);

                assert.notCalled(image.save);
            });

            it("should save current image if reference does not exist", async () => {
                const browser = await initBrowser_({ browser: stubBrowser_({ getScreenshotPath: () => "/ref/path" }) });
                const image = stubImage_();
                fs.existsSync.withArgs("/ref/path").returns(false);
                ElementsScreenShooter.prototype.capture.resolves({ image, meta: {} });

                await fn(browser);

                assert.calledOnce(image.save);
            });

            it("should not fail if there is no reference image", async () => {
                fs.existsSync.returns(false);
                const browser = await initBrowser_();

                await assert.isFulfilled(fn(browser));
            });

            it('should create "NoRefImageError" error with given parameters', async () => {
                sandbox.stub(NoRefImageError, "create").returns(Object.create(NoRefImageError.prototype));
                fs.existsSync.returns(false);
                temp.path.returns("/curr/path");

                const currImage = stubImage_({ size: { width: 100, height: 200 } });
                ElementsScreenShooter.prototype.capture.resolves({ image: currImage, meta: {} });

                const browser = await initBrowser_({ browser: stubBrowser_({ getScreenshotPath: () => "/ref/path" }) });

                await fn(browser, "state");

                assert.calledOnceWith(
                    NoRefImageError.create,
                    "state",
                    { path: "/curr/path", size: { width: 100, height: 200 } },
                    { path: "/ref/path", relativePath: "../path", size: null },
                );
            });

            it('should remember several "NoRefImageError" errors', async () => {
                fs.existsSync.returns(false);
                temp.path.returns("/curr/path");

                const browser = await initBrowser_();

                await fn(browser, "foo");
                await fn(browser, "bar");

                const [firstError, secondError] =
                    browser.publicAPI.executionContext.testplaneCtx.assertViewResults.get();
                assert.instanceOf(firstError, NoRefImageError);
                assert.instanceOf(secondError, NoRefImageError);
                assert.notEqual(firstError, secondError);
            });

            describe("update refs", () => {
                beforeEach(() => RuntimeConfig.getInstance.returns({ updateRefs: true, tempOpts: {} }));

                it("should be fulfilled if there is not reference image", async () => {
                    fs.existsSync.returns(false);
                    const browser = await initBrowser_();

                    await assert.isFulfilled(fn(browser));
                });

                it("should reject on reference update fail", async () => {
                    fs.existsSync.returns(false);
                    updateRefs.handleNoRefImage.throws();
                    const browser = await initBrowser_();

                    await assert.isRejected(fn(browser));
                });

                it('should pass browser emitter to "handleNoRefImage" handler', async () => {
                    fs.existsSync.returns(false);
                    const browser = await initBrowser_();

                    await fn(browser);

                    assert.calledWith(updateRefs.handleNoRefImage, sinon.match.any, sinon.match.any, sinon.match.any, {
                        emitter: browser.emitter,
                    });
                });
            });

            describe("image compare", () => {
                it("should add opts from runtime config to temp", async () => {
                    Image.compare.resolves({ equal: true, diffImage: { createBuffer: sandbox.stub() } });
                    RuntimeConfig.getInstance.returns({ tempOpts: { some: "opts" } });
                    const browser = await initBrowser_();

                    await fn(browser);

                    assert.calledOnceWith(temp.attach, { some: "opts", suffix: ".png" });
                });

                it("should compare a current image with a reference", async () => {
                    const config = mkConfig_({ getScreenshotPath: () => "/ref/path" });
                    const image = stubImage_();
                    Image.compare.resolves({ equal: true, diffImage: { createBuffer: sandbox.stub() } });
                    temp.path.returns("/curr/path");
                    fs.readFile.withArgs("/ref/path").resolves("refPngBuffer");
                    ElementsScreenShooter.prototype.capture.resolves({ image, meta: {} });
                    image.toPngBuffer.resolves("currPngBuffer");
                    const browser = await initBrowser_({ browser: stubBrowser_(config) });

                    await fn(browser);

                    assert.calledOnceWith(Image.compare, "refPngBuffer", "currPngBuffer");
                });

                it("should not save current image if images are equal", async () => {
                    const image = stubImage_();
                    const browser = await initBrowser_({
                        browser: stubBrowser_({ getScreenshotPath: () => "/ref/path" }),
                    });
                    fs.readFile.withArgs("/ref/path").resolves("refPngBuffer");
                    image.toPngBuffer.resolves("currPngBuffer");
                    Image.compare
                        .withArgs("refPngBuffer", "currPngBuffer")
                        .resolves({ equal: true, diffImage: { createBuffer: sandbox.stub() } });
                    ElementsScreenShooter.prototype.capture.resolves({ image, meta: {} });

                    await fn(browser);

                    assert.notCalled(fs.outputFile);
                });

                it("should save current image if images are not equal", async () => {
                    const image = stubImage_();
                    const browser = await initBrowser_({
                        browser: stubBrowser_({ getScreenshotPath: () => "/ref/path" }),
                    });
                    image.toPngBuffer.resolves("currPngBuffer");
                    Image.compare.withArgs("/ref/path", "currPngBuffer").resolves({ equal: false });
                    temp.path.returns("/curr/path");
                    ElementsScreenShooter.prototype.capture.resolves({ image, meta: {} });

                    await fn(browser);

                    assert.calledOnceWith(fs.outputFile, "/curr/path", "currPngBuffer");
                });

                it("should compare images with given set of parameters", async () => {
                    const config = mkConfig_({
                        tolerance: 100,
                        antialiasingTolerance: 200,
                        compareOpts: { stopOnFirstFail: true },
                        getScreenshotPath: () => "/ref/path",
                    });
                    const browser = await initBrowser_({ browser: stubBrowser_(config) });

                    fs.existsSync.withArgs("/ref/path").returns(true);
                    fs.readFile.withArgs("/ref/path").resolves("refPngBuffer");
                    ElementsScreenShooter.prototype.capture.resolves({
                        image: stubImage_(),
                        meta: { canHaveCaret: "foo bar", pixelRatio: 300 },
                    });

                    await fn(browser);

                    assert.calledOnceWith(Image.compare, "refPngBuffer", "defaultPngBuffer", {
                        canHaveCaret: "foo bar",
                        tolerance: 100,
                        antialiasingTolerance: 200,
                        pixelRatio: 300,
                        compareOpts: { stopOnFirstFail: true },
                    });
                });

                ["tolerance", "antialiasingTolerance"].forEach(option => {
                    it(`should compare images with given "${option}"`, async () => {
                        const config = mkConfig_({ [option]: 100 });
                        const browser = await initBrowser_({ browser: stubBrowser_(config) });

                        await fn(browser, null, null, { [option]: 500 });

                        assert.calledOnceWith(
                            Image.compare,
                            sinon.match.any,
                            sinon.match.any,
                            sinon.match({ [option]: 500 }),
                        );
                    });
                });

                describe("if images are not equal", () => {
                    beforeEach(() => {
                        Image.compare.resolves({ equal: false, diffImage: { createBuffer: sandbox.stub() } });
                    });

                    describe("assert refs", () => {
                        it("should not reject", async () => {
                            const browser = await initBrowser_();

                            await assert.isFulfilled(fn(browser));
                        });

                        it('should create "ImageDiffError" error with given parameters', async () => {
                            sandbox.stub(ImageDiffError, "create").returns(Object.create(ImageDiffError.prototype));

                            temp.path.returns("/curr/path");

                            const browser = await initBrowser_({
                                browser: stubBrowser_({ getScreenshotPath: () => "/ref/path" }),
                            });
                            const currImage = stubImage_({ size: { width: 100, height: 200 } });

                            ElementsScreenShooter.prototype.capture.resolves({ image: currImage, meta: {} });
                            Image.compare.resolves({
                                equal: false,
                                metaInfo: { refImg: { size: { width: 300, height: 400 } } },
                                diffImage: { createBuffer: sandbox.stub() },
                            });

                            await fn(browser, "state");

                            assert.calledOnceWith(
                                ImageDiffError.create,
                                sinon.match({
                                    stateName: "state",
                                    currImg: { path: "/curr/path", size: { width: 100, height: 200 } },
                                    refImg: { path: "/ref/path", size: { width: 300, height: 400 } },
                                }),
                            );
                        });

                        it('should remember several "ImageDiffError" errors', async () => {
                            const browser = await initBrowser_();

                            await fn(browser, "foo");
                            await fn(browser, "bar");

                            const [firstError, secondError] =
                                browser.publicAPI.executionContext.testplaneCtx.assertViewResults.get();
                            assert.instanceOf(firstError, ImageDiffError);
                            assert.instanceOf(secondError, ImageDiffError);
                            assert.notEqual(firstError, secondError);
                        });

                        describe("passing diff options", () => {
                            it("should pass diff options for passed image paths", async () => {
                                const config = mkConfig_({ getScreenshotPath: () => "/reference/path" });
                                const browser = await initBrowser_({ browser: stubBrowser_(config) });
                                temp.path.returns("/current/path");

                                await fn(browser);
                                const e = browser.publicAPI.executionContext.testplaneCtx.assertViewResults.get()[0];

                                assert.match(e.diffOpts, { current: "/current/path", reference: "/reference/path" });
                            });

                            it("should pass diff options with passed compare options", async () => {
                                const config = {
                                    tolerance: 100,
                                    system: { diffColor: "#111111" },
                                };
                                const browser = await initBrowser_({ browser: stubBrowser_(config) });

                                await fn(browser);
                                const e = browser.publicAPI.executionContext.testplaneCtx.assertViewResults.get()[0];

                                assert.match(e.diffOpts, { tolerance: 100, diffColor: "#111111" });
                            });

                            it("should pass diff bounds to error", async () => {
                                Image.compare.resolves({
                                    diffBounds: { left: 0, top: 0, right: 10, bottom: 10 },
                                    diffImage: { createBuffer: sandbox.stub() },
                                });
                                const browser = await initBrowser_();

                                await fn(browser);

                                const e = browser.publicAPI.executionContext.testplaneCtx.assertViewResults.get()[0];

                                assert.deepEqual(e.diffBounds, { left: 0, top: 0, right: 10, bottom: 10 });
                            });

                            it("should pass diff clusters to error", async () => {
                                Image.compare.resolves({
                                    diffClusters: [{ left: 0, top: 0, right: 10, bottom: 10 }],
                                    diffImage: { createBuffer: sandbox.stub() },
                                });
                                const browser = await initBrowser_();

                                await fn(browser);
                                const e = browser.publicAPI.executionContext.testplaneCtx.assertViewResults.get()[0];

                                assert.deepEqual(e.diffClusters, [{ left: 0, top: 0, right: 10, bottom: 10 }]);
                            });
                        });
                    });

                    describe("update refs", () => {
                        beforeEach(() => RuntimeConfig.getInstance.returns({ updateRefs: true, tempOpts: {} }));

                        it("should be fulfilled", async () => {
                            const browser = await initBrowser_();

                            await assert.isFulfilled(fn(browser));
                        });

                        ["tolerance", "antialiasingTolerance"].forEach(option => {
                            describe(`should update with "${option}" option`, () => {
                                it(`from config option "${option}"`, async () => {
                                    const config = mkConfig_({ [option]: 1 });
                                    const browser = await initBrowser_({ browser: stubBrowser_(config) });

                                    await fn(browser);

                                    assert.calledOnceWith(
                                        updateRefs.handleImageDiff,
                                        sinon.match.any,
                                        sinon.match.any,
                                        sinon.match.any,
                                        sinon.match({ [option]: 1 }),
                                    );
                                });

                                it(`from config option "assertViewOpts" even if it is set in "${option}"`, async () => {
                                    const config = mkConfig_({
                                        [option]: 1,
                                        assertViewOpts: {
                                            [option]: 2,
                                        },
                                    });
                                    const browser = await initBrowser_({ browser: stubBrowser_(config) });

                                    await fn(browser);

                                    assert.calledOnceWith(
                                        updateRefs.handleImageDiff,
                                        sinon.match.any,
                                        sinon.match.any,
                                        sinon.match.any,
                                        sinon.match({ [option]: 2 }),
                                    );
                                });

                                it(`from "assertView" command even if it is set in "assertViewOpts" and "${option}"`, async () => {
                                    const config = mkConfig_({
                                        [option]: 1,
                                        assertViewOpts: {
                                            [option]: 2,
                                        },
                                    });
                                    const browser = await initBrowser_({ browser: stubBrowser_(config) });

                                    await fn(browser, null, null, { [option]: 3 });

                                    assert.calledOnceWith(
                                        updateRefs.handleImageDiff,
                                        sinon.match.any,
                                        sinon.match.any,
                                        sinon.match.any,
                                        sinon.match({ [option]: 3 }),
                                    );
                                });
                            });
                        });

                        it('should pass browser emitter to "handleImageDiff" handler', async () => {
                            const browser = await initBrowser_();

                            await fn(browser);

                            assert.calledOnceWith(
                                updateRefs.handleImageDiff,
                                sinon.match.any,
                                sinon.match.any,
                                sinon.match.any,
                                sinon.match({ emitter: browser.emitter }),
                            );
                        });
                    });
                });

                describe("noise suppression", () => {
                    const size = { width: 100, height: 200 };
                    const shorter = { width: 100, height: 198 };
                    const diffBuffer = Buffer.from("original diff");
                    const diffRects = [{ left: 32, top: 0, right: 63, bottom: 31 }];
                    const compareOpts = Object.freeze({ shouldCluster: true, ignoreAntialiasing: true, tolerance: 2 });
                    let image, original;

                    beforeEach(() => {
                        image = stubImage_({ size });
                        original = {
                            equal: false,
                            metaInfo: { refImg: { size } },
                            differentPixels: 600,
                            totalPixels: 20000,
                            diffClusters: [{ left: 1, top: 0, right: 3, bottom: 199 }],
                            diffImage: { createBuffer: sandbox.stub().resolves(diffBuffer) },
                        };
                        Image.compare.resolves(original);
                        ElementsScreenShooter.prototype.capture.resolves({ image, meta: {} });
                        fs.readFile.resolves("refPngBuffer");
                        temp.path.onFirstCall().returns("actual.png");
                        temp.path.onSecondCall().returns("diff.png");
                        sandbox.stub(mlDiff, "compare");
                    });

                    const run = async opts => {
                        const config = mkConfig_({ tolerance: 3, antialiasingTolerance: 4, compareOpts });
                        const browser = await initBrowser_({ browser: stubBrowser_(config) });

                        await fn(browser, "state", "selector", opts);

                        return browser.publicAPI.executionContext.testplaneCtx.assertViewResults.get()[0];
                    };

                    const assertPlainPass = result => {
                        assert.notCalled(mlDiff.compare);
                        assert.notCalled(original.diffImage.createBuffer);
                        assert.notCalled(fs.outputFile);
                        assert.notInstanceOf(result, ImageDiffError);
                        assert.notProperty(result, "meta");
                        assert.deepEqual(result.refImg.size, original.metaInfo.refImg.size);
                    };

                    for (const [reason, pixels, limit] of [
                        ["images match", 0, undefined],
                        ["the diff is at the pixel allowance", 600, 600],
                        ["the diff is at the percentage allowance", 600, "3%"],
                    ]) {
                        it(`skips alignment and ML when ${reason}`, async () => {
                            original.equal = pixels === 0;
                            original.differentPixels = pixels;

                            const result = await run({ useMlDiffModel: true, ignoreDiffPixelCount: limit });

                            assert.notCalled(verticalDrift.tryAlign);
                            assertPlainPass(result);
                        });
                    }

                    it("updates references without applying alignment or ML", async () => {
                        RuntimeConfig.getInstance.returns({ tempOpts: {}, updateRefs: true });

                        await run({ useMlDiffModel: true });

                        assert.notCalled(verticalDrift.tryAlign);
                        assert.notCalled(mlDiff.compare);
                        assert.calledOnce(updateRefs.handleImageDiff);
                    });

                    for (const useMlDiffModel of [undefined, false]) {
                        it(`tries alignment but skips ML with useMlDiffModel=${useMlDiffModel}`, async () => {
                            const error = await run({ useMlDiffModel });

                            assert.calledOnce(verticalDrift.tryAlign);
                            assert.notCalled(mlDiff.compare);
                            assert.instanceOf(error, ImageDiffError);
                            assert.notProperty(error, "meta");
                            assert.notProperty(error, "diffRects");
                        });
                    }

                    const assertSavedDiff = result => {
                        assert.deepEqual(result.currImg, { path: "actual.png", size });
                        assert.deepEqual(result.diffImg, { path: "diff.png", size });
                        assert.calledWith(fs.outputFile, "actual.png", "defaultPngBuffer");
                        assert.calledWith(fs.outputFile, "diff.png", diffBuffer);
                        assert.notProperty(result, "diffRects");
                    };

                    for (const useMlDiffModel of [true, "default@1", "default@latest"]) {
                        it(`saves the images when useMlDiffModel=${useMlDiffModel} accepts a diff`, async () => {
                            mlDiff.compare.resolves({ equal: true });

                            const result = await run({ useMlDiffModel });

                            assert.callOrder(Image.compare, verticalDrift.tryAlign, mlDiff.compare);
                            assert.calledOnceWithExactly(
                                mlDiff.compare,
                                "refPngBuffer",
                                "defaultPngBuffer",
                                "default@1",
                            );
                            assert.deepEqual(result.meta, { mlModel: "default@1" });
                            assertSavedDiff(result);
                        });
                    }

                    it("preserves comparison options and ML highlights when restoring a failure", async () => {
                        mlDiff.compare.resolves({ equal: false, diffRects });

                        const error = await run({ useMlDiffModel: true });

                        assert.instanceOf(error, ImageDiffError);
                        assert.include(error.diffOpts, { tolerance: 3, antialiasingTolerance: 4 });
                        assert.deepInclude(Image.compare.firstCall.args[2], {
                            tolerance: 3,
                            antialiasingTolerance: 4,
                            compareOpts,
                        });

                        const restored = ImageDiffError.fromObject({ ...error });
                        assert.deepEqual(restored.diffRects, diffRects);
                        assert.deepEqual(restored.meta, { mlModel: "default@1" });
                    });

                    it("keeps the original failure without ML metadata when comparison is unavailable", async () => {
                        mlDiff.compare.resolves({ equal: false });

                        const error = await run({ useMlDiffModel: true });

                        assert.calledOnce(mlDiff.compare);
                        assert.instanceOf(error, ImageDiffError);
                        assert.deepEqual(error.diffBuffer, diffBuffer);
                        assert.notProperty(error, "meta");
                        assert.notProperty(error, "diffRects");
                    });

                    describe("with a cropped overlap", () => {
                        let getMlInputs;

                        beforeEach(() => {
                            original.metaInfo.refImg.size = shorter;
                            getMlInputs = sandbox.stub().returns(["refPngBuffer", "actualCrop"]);
                            verticalDrift.tryAlign.resolves({
                                equal: false,
                                differentPixels: 10,
                                totalPixels: shorter.height * shorter.width,
                                referenceOffsetY: -1,
                                height: shorter.height,
                                getMlInputs,
                            });
                        });

                        it("skips encoding cropped PNGs when the overlap is within the allowance", async () => {
                            const result = await run({ useMlDiffModel: true, ignoreDiffPixelCount: 10 });

                            assert.notCalled(getMlInputs);
                            assertPlainPass(result);
                        });

                        const compareOverlap = async () => {
                            const result = await run({ useMlDiffModel: true });

                            assert.calledOnceWith(
                                verticalDrift.tryAlign,
                                "refPngBuffer",
                                "defaultPngBuffer",
                                image,
                                original,
                                Image.compare.firstCall.args[2],
                            );
                            assert.calledOnceWith(mlDiff.compare, "refPngBuffer", "actualCrop", "default@1");
                            assert.deepEqual(result.refImg.size, shorter);
                            assert.deepEqual(result.currImg.size, size);
                            assert.deepEqual(result.diffClusters, original.diffClusters);
                            assert.equal(result.differentPixels, 600);
                            assert.equal(result.diffRatio, 0.03);
                            assert.deepEqual(result.meta, { mlModel: "default@1", referenceOffsetY: -1 });

                            return result;
                        };

                        it("saves the full diff when ML accepts the overlap", async () => {
                            mlDiff.compare.resolves({ equal: true });

                            assertSavedDiff(await compareOverlap());
                        });

                        it("reports highlights on the full image when ML rejects the overlap", async () => {
                            mlDiff.compare.resolves({ equal: false, diffRects });

                            const error = await compareOverlap();

                            assert.instanceOf(error, ImageDiffError);
                            assert.deepEqual(error.diffBuffer, diffBuffer);
                            assert.deepEqual(error.diffRects, [{ left: 32, top: 1, right: 63, bottom: 32 }]);
                        });
                    });
                });

                describe("if ignoreDiffPixelCount is specified", () => {
                    beforeEach(() => {
                        sandbox.stub(ImageDiffError, "create").returns(Object.create(ImageDiffError.prototype));
                        Image.compare.resolves({
                            equal: false,
                            diffImage: { createBuffer: sandbox.stub() },
                            differentPixels: 10,
                            totalPixels: 50,
                        });
                    });

                    describe("as number", () => {
                        it("and images are still considered not same", async () => {
                            const browser = await initBrowser_();

                            await fn(browser, "state", "selector", { ignoreDiffPixelCount: 5 });

                            assert.calledOnceWith(
                                ImageDiffError.create,
                                sinon.match({
                                    differentPixels: 10,
                                    diffRatio: 0.2,
                                }),
                            );
                        });

                        it("and images are considered the same", async () => {
                            const browser = await initBrowser_();

                            await fn(browser, "state", "selector", { ignoreDiffPixelCount: 20 });

                            assert.notCalled(ImageDiffError.create);
                        });
                    });

                    describe("as percent string", () => {
                        it("and images are still considered not same", async () => {
                            const browser = await initBrowser_();

                            await fn(browser, "state", "selector", { ignoreDiffPixelCount: "10%" });

                            assert.calledOnceWith(
                                ImageDiffError.create,
                                sinon.match({
                                    differentPixels: 10,
                                    diffRatio: 0.2,
                                }),
                            );
                        });

                        it("and images are considered the same", async () => {
                            const browser = await initBrowser_();

                            await fn(browser, "state", "selector", { ignoreDiffPixelCount: "40%" });

                            assert.notCalled(ImageDiffError.create);
                        });

                        describe("and value is not valid", () => {
                            [
                                { caseName: "negative value", value: "-4%" },
                                { caseName: "more than 100", value: "146%" },
                                { caseName: "not a percent number", value: "5" },
                                { caseName: "not a number", value: "foo" },
                            ].forEach(({ caseName, value }) => {
                                it(caseName, async () => {
                                    const browser = await initBrowser_();

                                    await assert.isRejected(
                                        fn(browser, "state", "selector", { ignoreDiffPixelCount: value }),
                                    );
                                });
                            });
                        });
                    });
                });
            });

            it("should remember several success assert view calls", async () => {
                Image.compare
                    .onFirstCall()
                    .resolves({ equal: true, metaInfo: { refImg: { size: { height: 200, width: 100 } } } })
                    .onSecondCall()
                    .resolves({ equal: true, metaInfo: { refImg: { size: { height: 400, width: 300 } } } });
                const getScreenshotPath = sandbox.stub();

                getScreenshotPath
                    .withArgs(sinon.match.any, "plain")
                    .returns("/ref/path/plain")
                    .withArgs(sinon.match.any, "complex")
                    .returns("/ref/path/complex");

                const bufferPlain = Buffer.from("plain-data", "base64");
                const bufferComplex = Buffer.from("complex-data", "base64");

                fs.readFileSync
                    .withArgs("/ref/path/plain")
                    .returns(bufferPlain)
                    .withArgs("/ref/path/complex")
                    .returns(bufferComplex);

                const imagePlain = stubImage_({ size: { width: 100, height: 200 } });
                const imageComplex = stubImage_({ size: { width: 300, height: 400 } });

                Image.create.withArgs(bufferPlain).returns(imagePlain).withArgs(bufferComplex).returns(imageComplex);

                const browser = await initBrowser_({ browser: stubBrowser_({ getScreenshotPath }) });

                await fn(browser, "plain");
                await fn(browser, "complex");

                assert.deepEqual(browser.publicAPI.executionContext.testplaneCtx.assertViewResults.get(), [
                    {
                        stateName: "plain",
                        refImg: {
                            path: "/ref/path/plain",
                            relativePath: "../path/plain",
                            size: { width: 100, height: 200 },
                        },
                    },
                    {
                        stateName: "complex",
                        refImg: {
                            path: "/ref/path/complex",
                            relativePath: "../path/complex",
                            size: { width: 300, height: 400 },
                        },
                    },
                ]);
            });
        });
    });
});
