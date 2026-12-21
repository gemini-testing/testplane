"use strict";

const fs = require("fs-extra");
const path = require("path");
const crypto = require("crypto");
const _ = require("lodash");
const { pngValidator: validatePng } = require("png-validator");
const mlDiff = require("../../../ml-diff");
const { compareScreenshots } = require("./compare-screenshots");
const { ElementsScreenShooter } = require("../../screen-shooter/elements-screen-shooter");
const { ViewportScreenShooter } = require("../../screen-shooter/viewport-screen-shooter");
const temp = require("../../../temp");
const { getCaptureProcessors } = require("./capture-processors");
const RuntimeConfig = require("../../../config/runtime-config");
const AssertViewResults = require("./assert-view-results");
const { BaseStateError } = require("./errors/base-state-error");
const { addTestplaneSelectivityPngDependency } = require("../../cdp/selectivity/testplane-selectivity");
const { AssertViewError } = require("./errors/assert-view-error");

const makeDebug = require("debug");
const debug = makeDebug("testplane:screenshots:assert-view");

const HEADLESS_CHROME_ARG_RE = /^-{0,2}headless(?:=|$)/;

const getShortDebugId = debugId => crypto.createHash("sha1").update(debugId).digest("hex").slice(0, 7);

const isHeadlessBrowser = chromeOptions => (chromeOptions?.args || []).some(arg => HEADLESS_CHROME_ARG_RE.test(arg));

const getEstimatedPixelRatioFromCapabilities = chromeOptions => {
    const pixelRatio = _.get(chromeOptions, "mobileEmulation.deviceMetrics.pixelRatio");

    return _.isFinite(pixelRatio) && pixelRatio > 0 ? pixelRatio : undefined;
};

const isPixelRatioEmulated = chromeOptions => Boolean(chromeOptions?.mobileEmulation);

module.exports.default = browser => {
    let elementsScreenShooterPromise;
    let viewportScreenShooterPromise;
    const { publicAPI: session, config } = browser;
    const {
        assertViewOpts,
        compareOpts,
        compositeImage,
        screenshotDelay,
        tolerance,
        antialiasingTolerance,
        disableAnimation,
    } = config;

    const { handleNoRefImage, handleImageDiff, handleInvalidRefImage } = getCaptureProcessors();

    const getDefaultOpts = opts => {
        const options = _.defaults(opts, assertViewOpts, {
            compositeImage,
            screenshotDelay,
            tolerance,
            antialiasingTolerance,
            disableAnimation,
        });

        if (options.useMlDiffModel !== undefined) {
            options.useMlDiffModel = mlDiff.resolveModel(options.useMlDiffModel);
        }

        return options;
    };

    const waitForStaticToLoad = async opts => {
        if (opts.waitForStaticToLoadTimeout) {
            // Interval between checks is "waitPageReadyTimeout / 10" ms, but at least 50ms and not more than 500ms
            await session.waitForStaticToLoad({
                timeout: opts.waitForStaticToLoadTimeout,
                interval: Math.min(Math.max(50, opts.waitForStaticToLoadTimeout / 10), 500),
            });
        }
    };

    const checkReference = async (state, currImgInst, currImgMeta, opts) => {
        const { testplaneCtx } = session.executionContext;
        const test = session.executionContext.ctx.currentTest;
        testplaneCtx.assertViewResults = testplaneCtx.assertViewResults || AssertViewResults.create();

        if (testplaneCtx.assertViewResults.hasState(state)) {
            return Promise.reject(new AssertViewError(`duplicate name for "${state}" state`));
        }

        const handleCaptureProcessorError = e =>
            e instanceof BaseStateError ? testplaneCtx.assertViewResults.add(e) : Promise.reject(e);

        const { tempOpts, updateRefs: isUpdatingRefs } = RuntimeConfig.getInstance();
        temp.attach(tempOpts);

        const currSize = currImgInst.getSize();
        const currImg = { path: temp.path(Object.assign(tempOpts, { suffix: ".png" })), size: currSize };

        const refImgAbsolutePath = config.getScreenshotPath(test, state);
        const refImgRelativePath = refImgAbsolutePath && path.relative(process.cwd(), refImgAbsolutePath);
        const refImg = { path: refImgAbsolutePath, relativePath: refImgRelativePath, size: null };
        const { emitter } = browser;

        if (!fs.existsSync(refImg.path)) {
            await currImgInst.save(currImg.path);

            if (isUpdatingRefs) {
                addTestplaneSelectivityPngDependency(refImg.path);
            }

            return handleNoRefImage(currImg, refImg, state, { emitter }).catch(e => handleCaptureProcessorError(e));
        }

        addTestplaneSelectivityPngDependency(refImg.path);

        const { canHaveCaret, pixelRatio } = currImgMeta;
        const imageCompareOpts = {
            tolerance: opts.tolerance,
            antialiasingTolerance: opts.antialiasingTolerance,
            canHaveCaret,
            pixelRatio,
            compareOpts,
        };
        const currBuffer = await currImgInst.toPngBuffer({ resolveWithObject: false });
        const refBuffer = await fs.readFile(refImg.path);

        try {
            validatePng(refBuffer);
        } catch (err) {
            await currImgInst.save(currImg.path);

            return handleInvalidRefImage(currImg, refImg, state, { emitter }).catch(e =>
                handleCaptureProcessorError(e),
            );
        }

        const result = await compareScreenshots(refBuffer, currBuffer, currImgInst, {
            compareOptions: imageCompareOpts,
            ignoreDiffPixelCount: opts.ignoreDiffPixelCount,
            updateRefs: isUpdatingRefs,
            model: opts.useMlDiffModel,
        });
        const { original } = result;

        Object.assign(refImg, original.metaInfo?.refImg);

        if (result.status === "match") {
            return testplaneCtx.assertViewResults.add({ stateName: state, refImg });
        }

        // Save the full screenshots even if the decision was made on a cropped overlap.
        const { diffBounds, diffClusters, differentPixels, totalPixels } = original;
        const diffRatio = differentPixels / totalPixels;
        const diffBuffer = await original.diffImage.createBuffer("png");

        await fs.outputFile(currImg.path, currBuffer);

        if (result.status === "accepted-by-ml") {
            const size = currSize.height > refImg.size.height ? currSize : refImg.size;
            const diffImg = { path: temp.path({ suffix: ".png" }), size };

            await fs.outputFile(diffImg.path, diffBuffer);

            return testplaneCtx.assertViewResults.add({
                stateName: state,
                refImg,
                currImg,
                diffImg,
                meta: result.meta,
                diffClusters,
                differentPixels,
                diffRatio,
            });
        }

        const { diffRects, meta } = result;
        const imageDiffOpts = {
            tolerance: opts.tolerance,
            antialiasingTolerance: opts.antialiasingTolerance,
            canHaveCaret,
            diffAreas: { diffBounds, diffClusters, ...(diffRects && { diffRects }) },
            ...(meta && { meta }),
            config,
            emitter,
            diffBuffer,
            differentPixels,
            diffRatio,
        };

        return handleImageDiff(currImg, refImg, state, imageDiffOpts).catch(e => handleCaptureProcessorError(e));
    };

    const assertView = async (state, selectors, opts) => {
        opts = getDefaultOpts(opts);

        let debugId = "debugId";
        try {
            const test = session.executionContext.ctx.currentTest;
            const fullDebugId = `${test.fullTitle()}.${browser.id}.${state}`;
            debugId = getShortDebugId(fullDebugId);
            opts.debugId = debugId;
            debug(`[${debugId}] assertView id: ${fullDebugId}`);
        } catch {
            /**/
        }
        debug(`[${debugId}] assertView selectors: %O`, selectors);
        debug(`[${debugId}] assertView opts: %O`, opts);

        if (!elementsScreenShooterPromise) {
            const { isWebdriverProtocol, shouldUsePixelRatio, needsCompatLib } = browser;
            const chromeOptions = session.requestedCapabilities?.["goog:chromeOptions"];
            elementsScreenShooterPromise = ElementsScreenShooter.create({
                camera: browser.camera,
                browser: browser.publicAPI,
                browserProperties: {
                    isWebdriverProtocol,
                    shouldUsePixelRatio,
                    needsCompatLib,
                    isHeadless: isHeadlessBrowser(chromeOptions),
                    isPixelRatioEmulated: isPixelRatioEmulated(chromeOptions),
                    estimatedPixelRatioFromCapabilities: getEstimatedPixelRatioFromCapabilities(chromeOptions),
                },
            });
        }

        const screenShooter = await elementsScreenShooterPromise;
        await waitForStaticToLoad(opts);
        const { image, meta } = await screenShooter.capture(selectors, opts);

        return checkReference(state, image, meta, opts);
    };

    const PSEUDO_SELECTOR_REGEXP = /(.*?)(::before|::after)\s*$/i;
    const getSelectorToWaitForExist = selector => {
        if (!_.isString(selector)) {
            return selector;
        }
        const match = selector.match(PSEUDO_SELECTOR_REGEXP);
        if (!match) {
            return selector;
        }
        const elementSelector = match[1].trim();
        return elementSelector || selector;
    };

    const waitSelectorsForExist = async (browser, selectors) => {
        await Promise.all(
            [].concat(selectors).map(selector =>
                browser
                    .$(getSelectorToWaitForExist(selector))
                    .then(el => el.waitForExist())
                    .catch(() => {
                        throw new Error(
                            `element ("${selector}") still not existing after ${browser.options.waitforTimeout} ms`,
                        );
                    }),
            ),
        );
    };

    const assertViewBySelector = async (browser, state, selectors, opts) => {
        await waitSelectorsForExist(browser, selectors);

        return assertView(state, selectors, opts);
    };

    const assertViewByViewport = async (state, opts) => {
        opts = getDefaultOpts(opts);

        debug(`assertViewByViewport state: ${state}, opts: %O`, opts);

        if (!viewportScreenShooterPromise) {
            const { isWebdriverProtocol, shouldUsePixelRatio, needsCompatLib } = browser;
            const chromeOptions = session.requestedCapabilities?.["goog:chromeOptions"];
            viewportScreenShooterPromise = ViewportScreenShooter.create({
                camera: browser.camera,
                browser: browser.publicAPI,
                browserProperties: {
                    isWebdriverProtocol,
                    shouldUsePixelRatio,
                    needsCompatLib,
                    isHeadless: isHeadlessBrowser(chromeOptions),
                    isPixelRatioEmulated: isPixelRatioEmulated(chromeOptions),
                    estimatedPixelRatioFromCapabilities: getEstimatedPixelRatioFromCapabilities(chromeOptions),
                },
            });
        }

        const vpScreenShooter = await viewportScreenShooterPromise;
        await waitForStaticToLoad(opts);
        const { image, meta } = await vpScreenShooter.capture(opts);

        return checkReference(state, image, meta, opts);
    };

    const shouldAssertViewport = selectorsOrOpts => {
        return !(typeof selectorsOrOpts === "string" || _.isArray(selectorsOrOpts));
    };

    session.addCommand("assertView", async function (state, selectorsOrOpts, opts = {}) {
        return shouldAssertViewport(selectorsOrOpts)
            ? assertViewByViewport(state, selectorsOrOpts || opts)
            : assertViewBySelector(this, state, selectorsOrOpts, opts);
    });

    session.addCommand(
        "assertView",
        async function (state, opts = {}) {
            await this.waitForExist({ timeoutMsg: "custom timeout msg" }).catch(() => {
                throw new Error(
                    `element ("${this.selector}") still not existing after ${this.options.waitforTimeout} ms`,
                );
            });

            return assertView(state, this, opts);
        },
        true,
    );
};
