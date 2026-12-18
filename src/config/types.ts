import type { BrowserConfig } from "./browser-config";
import type { BrowserTestRunEnvOptions } from "../runner/browser-env/vite/types";
import type { Cookie, Test } from "../types";
import type { ChildProcessWithoutNullStreams } from "child_process";
import type { RequestOptions } from "https";
import type { Config } from "./index";
import type { SelectivityCompressionType } from "../browser/cdp/selectivity/types";
import type { CropMargins } from "../browser/camera";
import { DisableHoverMode } from "../browser/isomorphic/types";
import { RequestLibOptions } from "@testplane/wdio-types/build/Options";

export interface CompareOptsConfig {
    shouldCluster: boolean;
    clustersSize: number;
    stopOnFirstFail: boolean;
}

export interface BuildDiffOptsConfig {
    ignoreAntialiasing: boolean;
    ignoreCaret: boolean;
}

export interface AssertViewOpts {
    /**
     * DOM-node selectors which will be ignored (painted with a black rectangle) when comparing images.
     *
     * @defaultValue `[]`
     */
    ignoreElements?: string | Array<string>;
    /**
     * Ability to set capture element from the top area or from current position.
     *
     * @remarks
     * In the first case viewport will be scrolled to the top of the element.
     *
     * @defaultValue `true`
     */
    captureElementFromTop?: boolean;
    /**
     * Disables check that element is outside of the viewport left, top, right or bottom bounds.
     *
     * @remarks
     * By default Testplane throws an error if element is outside the viewport bounds.
     * This option disables check that element is outside of the viewport left, top, right or bottom bounds.
     * And in this case if browser option {@link https://github.com/gemini-testing/testplane#compositeimage compositeImage} set to `false`, then only visible part of the element will be captured.
     * But if {@link https://github.com/gemini-testing/testplane#compositeimage compositeImage} set to `true` (default), then in the resulting screenshot will appear the whole element with not visible parts outside of the bottom bounds of viewport.
     *
     * @defaultValue `false`
     */
    allowViewportOverflow?: boolean;
    /**
     * Maximum allowed difference between colors.
     * Overrides config {@link https://github.com/gemini-testing/testplane#browsers browsers}.{@link https://github.com/gemini-testing/testplane#tolerance tolerance} value.
     *
     * @remarks
     * Indicates maximum allowed CIEDE2000 difference between colors. Used only in non-strict mode.
     * Increasing global default is not recommended, prefer changing tolerance for particular suites or states instead.
     * By default it's 3.0 which should be enough for the most cases.
     *
     * @defaultValue `3.0`
     */
    tolerance?: number;
    /**
     * Minimum difference in brightness (zero by default) between the darkest/lightest pixel (which is adjacent to the antialiasing pixel) and theirs adjacent pixels.
     * Overrides config {@link https://github.com/gemini-testing/testplane#browsers browsers}.{@link https://github.com/gemini-testing/testplane#antialiasingTolerance antialiasingTolerance} value.
     *
     * @remarks
     * Read more about this option in {@link https://github.com/gemini-testing/looks-same#comparing-images-with-ignoring-antialiasing looks-same}
     *
     * @defaultValue `4`
     */
    antialiasingTolerance?: number;
    /**
     * Allows testing of regions which bottom bounds are outside of a viewport height.
     * Overrides config {@link https://github.com/gemini-testing/testplane#browsers browsers}.{@link https://github.com/gemini-testing/testplane#compositeImage compositeImage} value.
     *
     * @remarks
     * In the resulting screenshot the area which fits the viewport bounds will be joined with the area which is outside of the viewport height.
     *
     * @defaultValue `true`
     */
    compositeImage?: boolean;
    /**
     * Allows to specify a delay (in milliseconds) before making any screenshot.
     * Overrides config {@link https://github.com/gemini-testing/testplane#browsers browsers}.{@link https://github.com/gemini-testing/testplane#screenshotDelay screenshotDelay} value.
     *
     * @remarks
     * This is useful when the page has elements which are animated or if you do not want to screen a scrollbar.
     *
     * @defaultValue `0`
     */
    screenshotDelay?: number;
    /**
     * Additional raw screenshot margins to crop, in physical pixels.
     *
     * Values are applied to every raw browser screenshot and merged with automatic calibration margins
     * by taking the larger margin for each side.
     * Useful to crop off the scrollbar, or the browser UI on exotic mobile devices.
     */
    cropMargins?: CropMargins;
    /**
     * Ability to set DOM-node selector which should be scroll when the captured element does not completely fit on the screen.
     *
     * @remarks
     * Useful when you capture the modal (popup). In this case a duplicate of the modal appears on the screenshot.
     * That happens because we scroll the page using `window` selector, which scroll only the background of the modal, and the modal itself remains in place.
     * Default value is `undefined` (it means scroll relative to `window`). Works only when `compositeImage` is `true` (default).
     *
     * @defaultValue `undefined`
     */
    selectorToScroll?: string;
    /**
     * Ability to disable animations and transitions while making a screenshot
     *
     * @remarks
     * Usefull when you capture screenshot of a page, having animations and transitions.
     * Iframe animations are only disabled when using webdriver protocol.
     *
     * @defaultValue `true`
     */
    disableAnimation?: boolean;
    /**
     * Controls whether hover effects should be disabled while making a screenshot
     * Works by injecting a style that sets pointer-events: none on all elements.
     *
     * @remarks
     * When capturing long screenshots that require scrolling, the mouse cursor stays at its original position
     * and can cause unwanted hover effects on captured chunks.
     *
     * - `"always"` — always injects the style, disabling hovers for every screenshot capture.
     * - `"when-scrolling-needed"` — only injects the style when the captured area requires scrolling
     *   (long screenshots, needing compositing). Hovers are disabled for the entire capture duration, including
     *   the first chunk. Single-viewport screenshots are unaffected.
     * - `"never"` — never injects the style.
     *
     * @defaultValue `"when-scrolling-needed"`
     */
    disableHover?: DisableHoverMode;
    /**
     * Ability to ignore a small amount of different pixels to classify screenshots as being "identical"
     *
     * @example 5
     * @example '1.5%'
     *
     * @remarks
     * Useful when you encounter a few pixels difference that cannot be eliminated using the tolerance and antialiasingTolerance settings.
     *
     * @note
     * This should be considered a last resort and only used in small number of cases where necessary.
     *
     * @defaultValue `4`
     */
    ignoreDiffPixelCount?: `${number}%` | number;
    /** Enable the latest default ML comparator, or pin a named version (e.g. "default@1"). Off by default. */
    useMlDiffModel?: boolean | `${string}@${number | "latest"}`;
    /**
     * Ability to wait for page to be fully ready before making screenshot.
     * This ensures (in following order):
     * - no script is running at the moment;
     * - fonts are no longer loading
     * - images are no longer loading
     * - external styles are loaded
     * - external scripts are no longer loading
     *
     * @remarks
     * If page is still not ready after non-zero timeout, there would only be a warning about it, no error is thrown.
     *
     * @note
     * Setting it to zero disables waiting for page to be ready.
     */
    waitForStaticToLoadTimeout?: number;
}

export interface ExpectOptsConfig {
    wait: number;
    interval: number;
}

// copied from Mocha.MochaOptions (cannot be used directly so that there are no conflicts in global variables)
export interface MochaOpts {
    /** Propagate uncaught errors? */
    allowUncaught?: boolean;

    /** Force `done` callback or promise? */
    asyncOnly?: boolean;

    /** bail on the first test failure. */
    bail?: boolean;

    /** Check for global variable leaks? */
    checkLeaks?: boolean;

    /** Color TTY output from reporter */
    color?: boolean;

    /** Delay root suite execution? */
    delay?: boolean;

    /** Show diff on failure? */
    diff?: boolean;

    /** Report tests without running them? */
    dryRun?: boolean;

    /** Test filter given string. */
    fgrep?: string;

    /** Tests marked `only` fail the suite? */
    forbidOnly?: boolean;

    /** Pending tests fail the suite? */
    forbidPending?: boolean;

    /** Full stacktrace upon failure? */
    fullTrace?: boolean;

    /** Variables expected in global scope. */
    globals?: string[];

    /** Test filter given regular expression. */
    grep?: string | RegExp;

    /** Enable desktop notifications? */
    growl?: boolean;

    /** Display inline diffs? */
    inlineDiffs?: boolean;

    /** Invert test filter matches? */
    invert?: boolean;

    /** Disable syntax highlighting? */
    noHighlighting?: boolean;

    /** Reporter name or constructor. */
    reporter?: string;

    /** Reporter settings object. */
    reporterOptions?: unknown;

    /** Number of times to retry failed tests. */
    retries?: number;

    /** Slow threshold value. */
    slow?: number;

    /** Timeout threshold value. */
    timeout?: number | string;

    /** Run jobs in parallel */
    parallel?: boolean;

    /** Max number of worker processes for parallel runs. */
    jobs?: number;

    /** Hooks to bootstrap the root suite with. */
    rootHooks?: unknown;

    /** Pathname of `rootHooks` plugin for parallel runs. */
    require?: string[];

    /** Should be `true` if `Mocha` process is running in a worker process. */
    isWorker?: boolean;

    /** Interface name or path to file with custom interface implementation. */
    ui?: string | ((suite: unknown) => void);
}

export type ErrorPattern = string | RegExp;

export type MaxFailuresConfig = number | { limit: number; patterns: ErrorPattern[] };

export interface MaxFailuresConfigParsed {
    limit: number;
    patterns: RegExp[] | null;
}

export interface SystemConfig {
    debug: boolean;
    mochaOpts: MochaOpts;
    expectOpts: ExpectOptsConfig;
    ctx: { [name: string]: unknown };
    patternsOnReject: ErrorPattern[];
    maxFailures: MaxFailuresConfigParsed;
    workers: number;
    testsPerWorker: number;
    diffColor: string;
    tempDir: string;
    parallelLimit: number;
    fileExtensions: Array<string>;
    testRunEnv: "nodejs" | "browser" | ["browser", BrowserTestRunEnvOptions];
}

type ReadinessProbeIsReadyFn = (response: Awaited<ReturnType<typeof globalThis.fetch>>) => boolean | Promise<boolean>;

type ReadinessProbeFn = (childProcess: ChildProcessWithoutNullStreams) => Promise<void>;

type ReadinessProbeObj = {
    url: string | null;
    isReady: ReadinessProbeIsReadyFn | null;
    timeouts: {
        waitServerTimeout: number;
        probeRequestTimeout: number;
        probeRequestInterval: number;
    };
};

type ReadinessProbe = ReadinessProbeFn | ReadinessProbeObj;

export enum TimeTravelMode {
    /** @description Record and save all test runs */
    On = "on",
    /** @description Do not record any test runs */
    Off = "off",
    /** @description Record and save all retries */
    RetriesOnly = "retries-only",
    /** @description Record all test runs, but save only last failed run  */
    LastFailedRun = "last-failed-run",
}

export const SelectivityMode = {
    /** @description Completely disables Testplane selectivity */
    Disabled: false,
    /** @description Skips running unchanged tests, does not update selectivity state after successful run */
    ReadOnly: "read-only",
    /** @description Runs unchanged tests, updates selectivity state after successful run */
    WriteOnly: "write-only",
    /** @description Skips running unchanged tests, updates selectivity state after successful run */
    Enabled: true,
} as const;

export type SelectivityModeValue = (typeof SelectivityMode)[keyof typeof SelectivityMode];

export interface TimeTravelConfigInput {
    mode: TimeTravelMode;
    network?: boolean | { enabled: boolean; maxBodySizeBytes?: number };
}

export interface TimeTravelConfig {
    mode: TimeTravelMode;
    network: {
        enabled: boolean;
        /** Maximum captured request or response body size in bytes. Defaults to 10 MiB. */
        maxBodySizeBytes: number;
    };
}

export type StateOpts = {
    path?: string;

    cookies?: boolean;
    localStorage?: boolean;
    sessionStorage?: boolean;

    cookieFilter?: (cookie: Cookie) => boolean;
    keepFile?: boolean;
};

export type SelectivityDependencyScope = "browser" | "testplane";
export type SelectivityDependencyReason =
    "browser-css-import" | "browser-js-coverage" | "testplane-js-import" | "testplane-assert-view-reference";

/**
 * @param {Object} dependency - Object with dependency scope and posix relative path
 * @param {"browser"|"testplane"|string} dependency.scope - Dependency scope
 * @param {string} dependency.relativePath - POSIX relative path
 * @returns mapped POSIX relative path, "true", if should be untouched, or "falsy", if should be ignored
 */
export type SelectivityMapDependencyRelativePathFn = (dependency: {
    scope: SelectivityDependencyScope;
    reason: SelectivityDependencyReason;
    relativePath: string;
}) => string | boolean | void;

/**
 * @param {Object} assetInfo - Object with dependency asset info
 * @param {"css"|"js"|string} assetInfo.type - Dependency type
 * @param {string} assetInfo.sourceUrl - dependency absolute source url
 * @param {string} assetInfo.sourceMapUrl - dependency absolute source map url
 * @returns mapped source map url, "true", if should be untouched, or "falsy", if should be ignored
 */
export type SelectivityMapSourceMapUrlFn = (assetInfo: {
    type: "css" | "js" | (string & NonNullable<unknown>);
    sourceUrl: string;
    sourceMapUrl: string;
}) => string | boolean | void;

export interface BrowserDownloadMirrors {
    chrome: string | null;
    chromium: string | null;
    firefox: string | null;
    geckodriver: string | null;
}

export type BrowserDownloadMirrorsInput = Partial<BrowserDownloadMirrors>;

/** Selenoid controller image and browser container settings. */
export interface DockerConfig {
    /** Defaults to ghcr.io/gemini-testing/selenoid:1.11.3-docker-29. Can be inherited from the top-level docker option. */
    selenoidImage?: string;
    /** Browser image platform. When pulling, prefers the Docker daemon's platform, then linux/amd64. */
    platform?: string;
    /** Selenoid controller platform. When pulling, prefers the Docker daemon's platform, then linux/amd64. */
    selenoidPlatform?: string;
    /** Absolute engine socket path on the daemon's Linux host. Defaults to /var/run/docker.sock. */
    socketPath?: string;
    image?: string;
    path?: string;
    port?: string;
    shmSize?: number;
    tmpfs?: Record<string, string>;
    volumes?: string[];
    hosts?: string[];
    [option: string]: unknown;
}

export interface CommonConfig {
    configPath?: string;
    automationProtocol: "webdriver";
    desiredCapabilities: WebdriverIO.Capabilities | null;
    sessionEnvFlags: Partial<
        Record<"isW3C" | "isChrome" | "isMobile" | "isIOS" | "isAndroid" | "isSauce" | "isSeleniumStandalone", boolean>
    >;
    gridUrl: string;
    docker: DockerConfig | null;
    baseUrl: string;
    sessionsPerBrowser: number;
    testsPerSession: number;
    retry: number;
    shouldRetry(testInfo: { ctx: Test; retriesLeft: number }): boolean | null;
    httpTimeout: number;
    urlHttpTimeout: number | null;
    pageLoadTimeout: number | null;
    sessionRequestTimeout: number | null;
    sessionQuitTimeout: number | null;
    testTimeout: number | null;
    waitTimeout: number;
    waitInterval: number;
    saveHistoryMode: "all" | "none" | "onlyFailed";
    takeScreenshotOnFails: {
        testFail: boolean;
        assertViewFail: boolean;
    };
    takeScreenshotOnFailsTimeout: number | null;
    takeScreenshotOnFailsMode: "fullpage" | "viewport";
    prepareBrowser(browser: WebdriverIO.Browser): void | null;
    screenshotPath: string | null;
    screenshotsDir(test: Test): string;
    calibrate: boolean;
    compositeImage: boolean;
    strictTestsOrder: boolean;
    screenshotMode: "fullpage" | "viewport" | "auto";
    screenshotDelay: number;
    tolerance: number;
    antialiasingTolerance: number;
    compareOpts: CompareOptsConfig;
    buildDiffOpts: BuildDiffOptsConfig;
    assertViewOpts: AssertViewOpts;
    expectOpts: ExpectOptsConfig;
    stateOpts?: StateOpts;
    meta: { [name: string]: unknown };
    windowSize: { width: number; height: number } | `${number}x${number}` | null;
    orientation: "landscape" | "portrait" | null;
    /** Was changed from "true" to "false" in testplane@9 */
    resetCursor: boolean;
    headers: Record<string, string> | null;

    transformRequest: (req: RequestLibOptions) => RequestLibOptions;
    transformResponse: (res: Response, req: RequestOptions) => Response;

    strictSSL: boolean | null;
    user: string | null;
    key: string | null;
    region: string | null;

    system: SystemConfig;
    headless: "old" | "new" | boolean | null;
    isolation: boolean;
    passive: boolean;
    useWsDriver: boolean;

    lastFailed: {
        only: boolean;
        input: string | Array<string>;
        output: string;
    };

    openAndWaitOpts: {
        timeout?: number;
        waitNetworkIdle: boolean;
        waitNetworkIdleTimeout: number;
        failOnNetworkError: boolean;
        ignoreNetworkErrorsPatterns: Array<RegExp | string>;
    };

    devServer: {
        command: string | null;
        cwd: string | null;
        env: Record<string, string>;
        args: Array<string>;
        logs: boolean;
        readinessProbe: ReadinessProbe;
        reuseExisting: boolean;
    };

    selectivity: {
        enabled: SelectivityModeValue;
        saveIncompleteDumpOnFail: boolean;
        sourceRoot: string;
        testDependenciesPath: string;
        compression: SelectivityCompressionType;
        disableSelectivityPatterns: string[];
        mapDependencyRelativePath: null | SelectivityMapDependencyRelativePathFn;
        mapSourceMapUrl: null | SelectivityMapSourceMapUrlFn;
        reportPath: string;
    };

    timeTravel: TimeTravelConfig;
}

export interface SetsConfig {
    files: string | Array<string>;
    ignoreFiles?: Array<string>;
    browsers?: Array<string>;
}

export interface SetsConfigParsed {
    files: Array<string>;
    ignoreFiles: Array<string>;
    browsers: Array<string>;
}

export type ProfilerLevel = 0 | 1 | 2 | 3;

export interface ProfilerConfig {
    /**
     * Amount of collected detail. Higher levels include all lower-level data.
     * `0` disables profiling; `1` covers lifecycle, test discovery, and resources; `2` adds tests, listeners, and pools;
     * `3` adds commands, modules, async activity, and browser-runtime telemetry.
     */
    level: ProfilerLevel;
    /** Path of the JSON result file, relative to the working directory. `null` disables file output. */
    output: string | null;
}

export interface ConfigLifecyclePhase {
    end(status?: "completed" | "failed" | "interrupted"): void;
}

export interface ConfigLifecycleObserver {
    startPhase(kind: string, name?: string): ConfigLifecyclePhase;
}

type PartialCommonConfig = Partial<
    Omit<
        CommonConfig,
        | "system"
        | "timeTravel"
        | "takeScreenshotOnFails"
        | "lastFailed"
        | "openAndWaitOpts"
        | "devServer"
        | "selectivity"
    >
> & {
    system?: Partial<Omit<SystemConfig, "maxFailures">> & { maxFailures?: MaxFailuresConfig };
    timeTravel?: TimeTravelMode | TimeTravelConfigInput;
    takeScreenshotOnFails?: Partial<CommonConfig["takeScreenshotOnFails"]>;
    lastFailed?: Partial<CommonConfig["lastFailed"]>;
    openAndWaitOpts?: Partial<CommonConfig["openAndWaitOpts"]>;
    devServer?: Omit<Partial<CommonConfig["devServer"]>, "readinessProbe"> & {
        readinessProbe?: Partial<CommonConfig["devServer"]["readinessProbe"]>;
    };
    selectivity?: Partial<CommonConfig["selectivity"]>;
};

export type HookType = (params: { config: Config }) => Promise<unknown> | unknown;

// Only browsers desiredCapabilities are required in input config
export type ConfigInputData = Partial<PartialCommonConfig> & {
    browsers: Record<string, PartialCommonConfig & { desiredCapabilities: WebdriverIO.Capabilities }>;
    browserDownloadMirrors?: BrowserDownloadMirrorsInput;
    plugins?: Record<string, unknown>;
    sets?: Record<string, SetsConfig>;
    prepareEnvironment?: () => void | Promise<void> | null;
    beforeAll?: HookType;
    afterAll?: HookType;
    profiler?: Partial<ProfilerConfig>;
};

export type ConfigInput = ConfigInputData | (() => ConfigInputData) | (() => Promise<ConfigInputData>);

export interface ConfigParsed extends CommonConfig {
    browsers: Record<string, BrowserConfig>;
    browserDownloadMirrors: BrowserDownloadMirrors;
    plugins: Record<string, Record<string, unknown>>;
    sets: Record<string, SetsConfigParsed>;
    prepareEnvironment?: () => void | Promise<void> | null;
    beforeAll?: HookType;
    afterAll?: HookType;
    profiler: ProfilerConfig;
}

export interface RuntimeConfig {
    extend: (data: unknown) => this;
    [key: string]: unknown;
}

declare module "." {
    export interface Config extends ConfigParsed {}
}

declare module "./browser-config" {
    export interface BrowserConfig extends CommonConfig {
        id: string;
    }
}
