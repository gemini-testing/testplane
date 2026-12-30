import path from "node:path";
import fs from "fs-extra";
import { CSSSelectivity } from "./css-selectivity";
import { JSSelectivity } from "./js-selectivity";
import type { ExistingBrowser } from "../../existing-browser";
import { getTestDependenciesWriter } from "./test-dependencies-writer";
import type { Test, TestDepsContext, TestDepsData } from "../../../types";
import { getSelectivityTestsPath, mergeSourceDependencies, transformSourceDependencies } from "./utils";
import { getHashWriter } from "./hash-writer";
import { Compression } from "./types";
import { getCollectedTestplaneJsDependencies, getCollectedTestplanePngDependencies } from "./testplane-selectivity";
import { getHashReader } from "./hash-reader";
import type { Config } from "../../../config";
import { MasterEvents } from "../../../events";
import { selectivityShouldWrite } from "./modes";
import { debugSelectivity } from "./debug";
import { getUsedDumpsTracker } from "./used-dumps-tracker";
import { DebuggerEvents } from "../domains/debugger";
import { CDPSessionId } from "../types";
import { createClickNavigationGuard, type ClickNavigationGuard } from "./navigation-guard";
import { CoveragePause, coverageHooksScripts, getCoveragePause } from "./coverage-hooks";

type StopSelectivityFn = (test: Test, drop: boolean) => Promise<void>;
type StopCoverageFn = (drop: boolean) => Promise<{ css: Set<string> | null; js: Set<string> | null }>;

/**
 * Called at the end of testplane run
 * Not using "Promise.all" here because all hashes are already calculated and cached at the start
 */
export const updateSelectivityHashes = async (config: Config, isRunFailed: boolean): Promise<void> => {
    const browserIds = config.getBrowserIds();
    const processedRoots = new Set();

    for (const browserId of browserIds) {
        const browserConfig = config.forBrowser(browserId);
        const { enabled, testDependenciesPath, compression, disableSelectivityPatterns, saveIncompleteDumpOnFail } =
            browserConfig.selectivity;
        const rootKey = `${testDependenciesPath}#${compression}`;

        if ((isRunFailed || browserConfig.lastFailed.only) && !saveIncompleteDumpOnFail) {
            continue;
        }

        if (!selectivityShouldWrite(enabled) || processedRoots.has(rootKey)) {
            continue;
        }

        const hashReader = getHashReader(testDependenciesPath, compression);
        const hashWriter = getHashWriter(testDependenciesPath, compression);

        for (const pattern of disableSelectivityPatterns) {
            const isChanged = await hashReader.patternHasChanged(pattern);

            if (isChanged) {
                hashWriter.addPatternDependencyHash(pattern);
            }
        }

        try {
            await hashWriter.save();
        } catch (cause) {
            throw new Error(["Selectivity: couldn't save test dependencies hash", String(cause)].join("\n"));
        }

        processedRoots.add(rootKey);
    }
};

/**
 * Called at the end of testplane run
 */
export const clearUnusedSelectivityDumps = async (config: Config, isRunFailed: boolean): Promise<void> => {
    if (process.env.TESTPLANE_SELECTIVITY_CLEAR_UNUSED_DUMPS === "false") {
        return;
    }

    const usedDumpsTracker = getUsedDumpsTracker();
    const browserIds = config.getBrowserIds();
    const selectivityRoots: string[] = [];

    for (const browserId of browserIds) {
        const browserConfig = config.forBrowser(browserId);
        const { enabled, testDependenciesPath, saveIncompleteDumpOnFail } = browserConfig.selectivity;

        if ((isRunFailed && !saveIncompleteDumpOnFail) || browserConfig.lastFailed.only) {
            continue;
        } else if (selectivityShouldWrite(enabled) && !selectivityRoots.includes(testDependenciesPath)) {
            selectivityRoots.push(testDependenciesPath);
        }
    }

    let filesTotal = 0;
    let filesDeleted = 0;

    // eslint-disable-next-line no-bitwise
    const rwMode = fs.constants.R_OK | fs.constants.W_OK;

    await Promise.all(
        selectivityRoots.map(async selectivityRoot => {
            if (!usedDumpsTracker.usedDumpsFor(selectivityRoot)) {
                return;
            }

            const testsPath = getSelectivityTestsPath(selectivityRoot);
            const accessError = await fs.access(testsPath, rwMode).catch((err: Error) => err);

            if (accessError) {
                if (!("code" in accessError && accessError.code === "ENOENT")) {
                    debugSelectivity(`Couldn't access "${testsPath}" to clear stale files: %O`, accessError);
                }

                return;
            }

            const testsFileNames = await fs.readdir(testsPath);

            filesTotal += testsFileNames.length;

            for (const testFileName of testsFileNames) {
                const extensionPosition = testFileName.indexOf(".json");

                // If the file does not look like selectivity test dependencies, skip it
                if (extensionPosition === -1) {
                    continue;
                }

                const dumpId = testFileName.slice(0, extensionPosition);

                if (!usedDumpsTracker.wasUsed(dumpId, selectivityRoot)) {
                    const filePath = path.join(testsPath, testFileName);

                    await fs
                        .unlink(filePath)
                        .then(() => {
                            filesDeleted++;
                        })
                        .catch(err => {
                            debugSelectivity(`Couldn't remove stale file "${filePath}": %O`, err);
                        });
                }
            }
        }),
    );

    if (filesDeleted) {
        debugSelectivity(`Out of ${filesTotal} dump files, ${filesDeleted} were considered as outdated and deleted`);
    }
};

const startBrowserCoverage = async (browser: ExistingBrowser): Promise<StopCoverageFn> => {
    const { sourceRoot, mapSourceMapUrl } = browser.config.selectivity;

    if (!browser.cdp) {
        throw new Error("Selectivity: Devtools connection is not established, couldn't record selectivity without it");
    }

    const cdp = browser.cdp;
    const handle = await browser.publicAPI.getWindowHandle();
    const { targetInfos } = await cdp.target.getTargets();
    const cdpTargetId = targetInfos.find(t => handle.includes(t.targetId))?.targetId;

    if (!cdpTargetId) {
        throw new Error(
            [
                "Selectivity: Couldn't find current page;",
                `\n\t- webdriver handle: ${handle}`,
                `\n\t- cdp targets: ${targetInfos.map(t => `"${t.targetId}"`).join(", ")}`,
            ].join(""),
        );
    }

    const wdSessionId = browser.sessionId;
    const cdpSessionId = await cdp.target.attachToTarget(cdpTargetId).then(r => r.sessionId);
    const pageLoadStrategy = browser.publicAPI.capabilities?.pageLoadStrategy ?? "normal";

    const cssSelectivity = new CSSSelectivity(cdp, cdpSessionId, wdSessionId, sourceRoot, mapSourceMapUrl);
    const jsSelectivity = new JSSelectivity(cdp, cdpSessionId, sourceRoot, mapSourceMapUrl);

    let pageSwitchPromise: Promise<void> = Promise.resolve();
    let debuggerPauseGeneration = 0;
    let isSelectivityStopped = false;
    // A failure to process coverage means the test's dependencies would be incomplete. Missing a dependency is worse
    // than failing the test (an incomplete dump silently under-runs later), so we remember the error and rethrow it
    // from stopSelectivity — but still resume the renderer so the browser is never left paused.
    let pageSwitchError: Error | null = null;
    let clickNavigationGuard: ClickNavigationGuard | null = null;

    const resume = async (): Promise<void> => {
        await cdp.debugger.resume(cdpSessionId).catch(() => {});
    };

    const debuggerPausedFn = ({ callFrames }: DebuggerEvents["paused"], eventCdpSessionId?: CDPSessionId): void => {
        if (eventCdpSessionId !== cdpSessionId) {
            return;
        }

        const pauseGeneration = ++debuggerPauseGeneration;
        const coveragePause = getCoveragePause(callFrames[0]?.functionName);
        const isBfcacheRestoreForClick =
            coveragePause === CoveragePause.BfcacheRestore && clickNavigationGuard?.onBfcacheRestorePause() === true;

        if (coveragePause === CoveragePause.BeforeUnload && !isSelectivityStopped) {
            // The injected top-frame beforeunload hook is a stable, synchronous navigation-intent signal. It avoids
            // deprecated and experimental Page navigation lifecycle events.
            clickNavigationGuard?.onBeforeUnloadPause();
        }

        if (isSelectivityStopped || !coveragePause) {
            void resume();
            return;
        }

        pageSwitchPromise = pageSwitchPromise.finally(async () => {
            try {
                // "beforeunload": leaving page still alive — snapshot+resolve it (captures it before a cross-process swap).
                // "page start" / bfcache restore: previous page done, next not started — resolve its tail, then reset
                // coverage and clear the script maps so the next page starts with a clean window and id namespace.
                const action =
                    coveragePause === CoveragePause.BeforeUnload
                        ? Promise.all([cssSelectivity.takeCoverageSnapshot(), jsSelectivity.takeCoverageSnapshot()])
                        : jsSelectivity.flushPage();

                await action;
            } catch (err) {
                pageSwitchError ||= err instanceof Error ? err : new Error(String(err));
            } finally {
                // A new document can pause while an older snapshot is pending. Only the latest handler owns resume.
                if (pauseGeneration === debuggerPauseGeneration) {
                    await resume();
                }

                // pageshow.persisted is emitted after the document was restored. It is the completion signal for a
                // BFCache navigation because a restored page does not emit a new DOMContentLoaded/load event, and
                // Page.frameNavigated delivery is not required for this injected stable marker.
                if (isBfcacheRestoreForClick) {
                    clickNavigationGuard?.completeBfcacheRestore();
                }
            }
        });
    };

    try {
        await Promise.all([
            cdp.dom.enable(cdpSessionId),
            cdp.target.setAutoAttach(cdpSessionId, { autoAttach: true, waitForDebuggerOnStart: false }),
            cdp.debugger.enable(cdpSessionId),
            cdp.page.enable(cdpSessionId),
            cdp.profiler.enable(cdpSessionId),
        ]);

        const collectors = await Promise.allSettled([cssSelectivity.start(), jsSelectivity.start()]);
        for (const result of collectors) {
            if (result.status === "rejected") {
                throw new Error(`Selectivity: Couldn't start selectivity:\n${String(result.reason)}`);
            }
        }

        cdp.debugger.on("paused", debuggerPausedFn);
        await Promise.all([
            cdp.page.addScriptToEvaluateOnNewDocument(cdpSessionId, { source: coverageHooksScripts.newDocument }),
            cdp.runtime
                .evaluate(cdpSessionId, { expression: coverageHooksScripts.currentDocument })
                .catch(() => undefined),
        ]);

        if (pageLoadStrategy !== "none") {
            clickNavigationGuard = createClickNavigationGuard({
                browser: browser.publicAPI,
                cdp,
                cdpSessionId,
                pageLoadStrategy,
                pageLoadTimeout: browser.config.pageLoadTimeout,
                waitForPageSwitch: () => pageSwitchPromise,
            });
        }
    } catch (err) {
        cdp.debugger.off("paused", debuggerPausedFn);
        await Promise.allSettled([cssSelectivity.stop(true), jsSelectivity.stop(true)]);
        await cdp.target.detachFromTarget(cdpSessionId).catch(() => {});
        throw err;
    }

    return async drop => {
        isSelectivityStopped = true;

        await pageSwitchPromise;

        clickNavigationGuard?.dispose();

        const [cssDependenciesPromise, jsDependenciesPromise] = await Promise.allSettled([
            cssSelectivity.stop(drop),
            jsSelectivity.stop(drop),
        ]);

        cdp.debugger.off("paused", debuggerPausedFn);
        cdp.target.detachFromTarget(cdpSessionId).catch(() => {});

        if (!drop && pageSwitchError) {
            throw pageSwitchError;
        }

        if (jsDependenciesPromise.status === "rejected") {
            throw jsDependenciesPromise.reason;
        }

        if (cssDependenciesPromise.status === "rejected") {
            throw cssDependenciesPromise.reason;
        }

        return { css: cssDependenciesPromise.value, js: jsDependenciesPromise.value };
    };
};

export const startSelectivity = async (browser: ExistingBrowser): Promise<StopSelectivityFn> => {
    const { enabled, compression, testDependenciesPath, mapDependencyRelativePath } = browser.config.selectivity;

    if (!selectivityShouldWrite(enabled)) {
        return () => Promise.resolve();
    }

    if (compression === Compression.ZSTD && !process.versions.zstd) {
        throw new Error(
            "Selectivity: Compression 'zstd' is not supported in your node version. Please, upgrade the node version to 22",
        );
    }

    const stopCoverage = browser.publicAPI.isChromium ? await startBrowserCoverage(browser) : null;

    /** @param drop only performs cleanup without writing anything. Should be "true" if test is failed */
    return async function stopSelectivity(test: Test, drop: boolean): Promise<void> {
        const { css, js } = stopCoverage ? await stopCoverage(drop) : { css: null, js: null };

        if (drop) {
            return;
        }

        const png = getCollectedTestplanePngDependencies();
        const hasCoverage = Boolean(css?.size || js?.size);

        // Non-Chromium browsers need an entry even when they used no references to reuse shared coverage.
        if (stopCoverage && !hasCoverage && !png?.size) {
            return;
        }

        const testDependencyWriter = getTestDependenciesWriter(testDependenciesPath, compression);
        const browserDeps = transformSourceDependencies({ css, js, png: null }, mapDependencyRelativePath, "browser");

        // Node imports alone must not make a test skippable without Chromium coverage.
        const testplaneDeps = transformSourceDependencies(
            { css: null, js: hasCoverage ? getCollectedTestplaneJsDependencies() : null, png },
            mapDependencyRelativePath,
            "testplane",
        );

        process.send?.({
            event: MasterEvents.TEST_DEPENDENCIES,
            context: {
                testDependenciesPath,
                compression,
                testId: test.id,
                fullTitle: test.fullTitle(),
                browserId: test.browserId,
            } satisfies TestDepsContext,
            data: mergeSourceDependencies(browserDeps, testplaneDeps) satisfies TestDepsData,
        });

        await testDependencyWriter.saveFor(test, browserDeps, testplaneDeps);
    };
};
