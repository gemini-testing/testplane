import url from "url";
import _ from "lodash";
import { attach, type AttachOptions, type ElementArray } from "@testplane/webdriverio";
import { sessionEnvironmentDetector } from "@testplane/wdio-utils";
import { Browser, BrowserOpts } from "./browser";
import { customCommandFileNames } from "./commands";
import { Camera, CaptureViewportImageOpts } from "./camera";
import { ClientBridge } from "./client-bridge";
import * as history from "./history";
import * as logger from "../utils/logger";
import { WEBDRIVER_PROTOCOL } from "../constants/config";
import { AsyncCleanupStack } from "../utils/async-cleanup-stack";
import { getSessionOptsFromConfig } from "../utils/session-opts";
import { MIN_CHROME_VERSION_SUPPORT_ISOLATION } from "../constants/browser";
import { isSupportIsolation } from "../utils/browser";
import { isRunInNodeJsEnv } from "../utils/config";
import { getTestContext } from "../utils/test-context";
import { Image } from "../image";
import type { CalibrationResult, Calibrator } from "./calibrator";
import { NEW_ISSUE_LINK } from "../constants/help";
import type { SessionOptions } from "./types";
import { Page } from "puppeteer-core";
import { CDP } from "./cdp";
import { WSDriverRequestAgent } from "./wsdriver";
import type * as browserSideUtilsImplementation from "./client-scripts/browser-utils/implementation";
import { BrowserConfig } from "../config/browser-config";

const OPTIONAL_SESSION_OPTS = ["transformRequest", "transformResponse"];

interface ScrollByParams {
    x: number;
    y: number;
    selector?: string;
}

const BROWSER_SESSION_HINT = "browser session";
const CDP_CONNECTION_HINT = "cdp connection";

function ensure<T>(value: T | undefined | null, hint?: string): asserts value is T {
    if (!value) {
        throw new Error(
            `Execution can't proceed, because a crucial component was not initialized${
                hint ? " (" + hint + ")" : ""
            }. This is likely due to a bug on our side.\n` +
                `\nPlease file an issue at ${NEW_ISSUE_LINK}, we will try to fix it as soon as possible.`,
        );
    }
}

export const getActivePuppeteerPage = async (session: WebdriverIO.Browser): Promise<Page | undefined> => {
    const puppeteer = await session.getPuppeteer();

    if (!puppeteer) {
        return;
    }

    const pages = await puppeteer.pages();

    if (!pages.length) {
        return;
    }

    const active = await session.getWindowHandle();

    for (const page of pages) {
        // eslint-disable-next-line @typescript-eslint/ban-ts-comment
        // @ts-expect-error need private _targetId
        if (page.target()._targetId === active) {
            return page;
        }
    }

    return pages[pages.length - 1];
};

export class ExistingBrowser extends Browser implements AsyncDisposable {
    protected _camera: Camera;
    protected _meta: Record<string, unknown>;
    protected _calibration?: CalibrationResult;
    protected _browserSideUtils?: ClientBridge<typeof browserSideUtilsImplementation>;
    protected _cdp: CDP | null = null;
    protected _wsDriver: WSDriverRequestAgent | null = null;
    protected _tags: Set<string> = new Set();
    private _cleanup = new AsyncCleanupStack();
    private _initializing: Promise<this> | null = null;
    private _closing: Promise<void> | null = null;

    static create(config: BrowserConfig, opts: BrowserOpts): ExistingBrowser {
        return new ExistingBrowser(config, opts);
    }

    constructor(config: BrowserConfig, opts: BrowserOpts) {
        super(config, opts);

        this._camera = Camera.create(this._config.screenshotMode, () => this._takeScreenshot());

        this._meta = this._initMeta();
    }

    init(session: SessionOptions, calibrator: Calibrator): Promise<this> {
        if (this._closing) return Promise.reject(new Error("Browser attachment is disposed"));
        this._initializing ??= this._attach(session, calibrator);
        return this._initializing;
    }

    private async _attach(
        { sessionId, sessionCaps, sessionOpts, cdpAvailable }: SessionOptions,
        calibrator: Calibrator,
    ): Promise<this> {
        await using cleanup = this._cleanup;
        this._session = await this._attachSession({ sessionId, sessionCaps, sessionOpts });
        this._cdp = cdpAvailable === false ? null : await CDP.create(this);
        if (this._cdp) this._cleanup.adopt(this._cdp, cdp => cdp.close());

        if (!isRunInNodeJsEnv(this._config)) {
            this._startCollectingCustomCommands();
        }

        this._extendStacktrace();
        this._addSteps();
        this._addHistory();

        await history.runGroup(
            {
                session: this._session,
                snapshotsPromiseRef: this._snapshotsPromiseRef,
                callstack: this._callstackHistory!,
                config: this._config,
            },
            "testplane: init browser",
            async () => {
                this._addCommands();

                await this._performIsolation({ sessionCaps, sessionOpts });

                this._callstackHistory?.clear();

                try {
                    if (this.config.prepareBrowser) {
                        this._profiler.withSpan(
                            "user.callback",
                            {
                                minLevel: 2,
                                name: this.config.prepareBrowser.name || "prepareBrowser",
                                attributes: { callback: "prepareBrowser", browserId: this.id },
                                quality: { source: "unavailable" },
                            },
                            () => this.config.prepareBrowser!(this.publicAPI),
                        );
                    }
                } catch (e: unknown) {
                    logger.warn(`WARN: couldn't prepare browser ${this.id}\n`, (e as Error)?.stack);
                }

                await this._prepareSession();
                await this._performCalibration(calibrator);
                await this._initBrowserSideUtils();
            },
        );

        this._cleanup = cleanup.move();
        return this;
    }

    markAsBroken({ stubBrowserCommands = false } = {}): void {
        if (this.state.isBroken) {
            return;
        }

        this.applyState({ isBroken: true });

        if (stubBrowserCommands) {
            this._stubCommands();
        }
    }

    quit(): Promise<void> {
        this._closing ??= (async (): Promise<void> => {
            await this._initializing?.catch(() => null);
            try {
                await this._cleanup.disposeAsync();
            } finally {
                this._meta = this._initMeta();
            }
        })();
        return this._closing;
    }

    [Symbol.asyncDispose](): Promise<void> {
        return this.quit();
    }

    open(url: string): Promise<WebdriverIO.Request | string | void> {
        ensure(this._session, BROWSER_SESSION_HINT);

        return this._session.url(url);
    }

    evalScript<T>(script: string): Promise<T> {
        ensure(this._session, BROWSER_SESSION_HINT);

        return this._session.execute(`return ${script}`);
    }

    injectScript(script: string): Promise<unknown> {
        ensure(this._session, BROWSER_SESSION_HINT);

        return this._session.execute(script);
    }

    get shouldUsePixelRatio(): boolean {
        return this._calibration ? this._calibration.usePixelRatio : true;
    }

    get isWebdriverProtocol(): boolean {
        return this._config.automationProtocol === WEBDRIVER_PROTOCOL;
    }

    get needsCompatLib(): boolean {
        return this._calibration ? this._calibration.needsCompatLib : false;
    }

    async captureViewportImage(opts?: CaptureViewportImageOpts): Promise<Image> {
        return this._camera.captureViewportImage(opts);
    }

    scrollBy(params: ScrollByParams): Promise<void> {
        ensure(this._session, BROWSER_SESSION_HINT);

        return this._session.execute(function (params) {
            // eslint-disable-next-line no-var
            var elem, xVal, yVal;

            if (params.selector) {
                elem = document.querySelector(params.selector);

                if (!elem) {
                    throw new Error(
                        "Scroll screenshot failed with: " +
                            'Could not find element with css selector specified in "selectorToScroll" option: ' +
                            params.selector,
                    );
                }

                xVal = elem.scrollLeft + params.x;
                yVal = elem.scrollTop + params.y;
            } else {
                elem = window;
                xVal = window.pageXOffset + params.x;
                yVal = window.pageYOffset + params.y;
            }

            return elem.scrollTo(xVal, yVal);
        }, params);
    }

    protected async _attachSession({
        sessionId,
        sessionCaps,
        sessionOpts = { capabilities: {} },
    }: SessionOptions): Promise<WebdriverIO.Browser> {
        const detectedSessionEnvFlags = sessionEnvironmentDetector({
            capabilities: sessionCaps!,
            requestedCapabilities: sessionOpts.capabilities,
        });

        const opts: AttachOptions = {
            sessionId,
            ...sessionOpts,
            ...getSessionOptsFromConfig(this._config, OPTIONAL_SESSION_OPTS),
            ...detectedSessionEnvFlags,
            ...this._config.sessionEnvFlags,
            options: sessionOpts,
            capabilities: { ...sessionOpts.capabilities, ...sessionCaps },
            requestedCapabilities: sessionOpts.capabilities,
        };

        if (this._config.useWsDriver && sessionCaps && sessionCaps["se:wsdriver"]) {
            const supportsWsDriverV1 = sessionCaps["se:wsdriverVersion"]?.split(", ").includes("1");

            if (supportsWsDriverV1) {
                this._wsDriver = WSDriverRequestAgent.create({
                    sessionId,
                    sessionCaps: sessionCaps as WebdriverIO.Capabilities,
                    headers: sessionOpts.headers as Record<string, string>,
                    browserConfig: this._config,
                });
                this._cleanup.adopt(this._wsDriver, driver => driver.close());

                opts.customWdRequestAgent = this._wsDriver;
            }
        }

        return attach(opts);
    }

    protected _initMeta(): Record<string, unknown> {
        const context = getTestContext();
        return {
            pid: process.pid,
            browserVersion: this.version,
            testXReqId: context?.testXReqId ?? null,
            traceparent: context?.traceparent ?? null,
            ...this._config.meta,
        };
    }

    protected _takeScreenshot(): Promise<string> {
        ensure(this._session, BROWSER_SESSION_HINT);
        return this._session.takeScreenshot();
    }

    protected _addCommands(): void {
        ensure(this._session, BROWSER_SESSION_HINT);
        this._addMetaAccessCommands(this._session);
        this._decorateUrlMethod(this._session);
        // The reason for doing this is that in webdriverio 8.26.2 there was a breaking change that made ElementsList an async iterator
        // https://github.com/webdriverio/webdriverio/pull/11874
        this._overrideGetElementsList(this._session);

        // eslint-disable-next-line @typescript-eslint/no-var-requires
        customCommandFileNames.forEach(command => require(`./commands/${command}`).default(this));

        super._addCommands();
    }

    protected _overrideGetElementsList(session: WebdriverIO.Browser): void {
        // prettier-ignore
        for (const attachToElement of [false, true]) {
            // @ts-expect-error This is a temporary hack to patch wdio's breaking changes.
            session.overwriteCommand("$$", async (origCommand, selector): Promise<WebdriverIO.ElementArray> => {
                    const arr: WebdriverIO.Element[] & Partial<Pick<ElementArray, "parent" | "foundWith" | "selector" | "props">> = [];
                    const res = await origCommand(selector) as unknown as WebdriverIO.ElementArray;

                    for await (const el of res) arr.push(el);

                    arr.parent = res.parent;
                    arr.foundWith = res.foundWith;
                    arr.selector = res.selector;
                    arr.props = res.props;

                    return arr as unknown as WebdriverIO.ElementArray;
                },
                attachToElement,
            );
        }
    }

    protected _addMetaAccessCommands(session: WebdriverIO.Browser): void {
        session.addCommand("setMeta", (key, value) => (this._meta[key] = value));
        session.addCommand("getMeta", key => (key ? this._meta[key] : this._meta));

        session.addCommand("addTag", (tag: string | string[]) => {
            if (Array.isArray(tag)) {
                tag.forEach(element => this._tags?.add(element));
            } else {
                this._tags?.add(tag);
            }
        });
    }

    protected _decorateUrlMethod(session: WebdriverIO.Browser): void {
        session.overwriteCommand(
            "url",
            async (origUrlFn, uri, params): Promise<void | string | WebdriverIO.Request> => {
                if (!uri) {
                    return session.getUrl();
                }

                const newUri = this._resolveUrl(uri);
                this._meta.url = newUri;

                if (this._config.urlHttpTimeout) {
                    this.setHttpTimeout(this._config.urlHttpTimeout);
                }

                const result = await origUrlFn(newUri, this._session?.isBidi ? params : undefined);

                if (this._config.urlHttpTimeout) {
                    this.restoreHttpTimeout();
                }

                // Trigger Time Travel snapshot collection
                if (this._callstackHistory) {
                    await history.requestDomSnapshots({
                        session,
                        callstack: this._callstackHistory,
                        snapshotsPromiseRef: this._snapshotsPromiseRef,
                        config: this._config,
                    });
                }

                if (this._browserSideUtils) {
                    await this._browserSideUtils.call("resetZoom", [], { injectScript: true });
                }

                return result;
            },
        );
    }

    protected _resolveUrl(uri: string): string {
        return this._config.baseUrl ? url.resolve(this._config.baseUrl, uri) : uri;
    }

    protected async _performBidiIsolation(sessionOpts: SessionOptions["sessionOpts"]): Promise<void> {
        ensure(this._session, BROWSER_SESSION_HINT);

        const puppeteer = await this._session.getPuppeteer();
        const browserCtxs = puppeteer.browserContexts();

        const incognitoCtx = await puppeteer.createIncognitoBrowserContext();
        const page = await incognitoCtx.newPage();

        if (sessionOpts?.automationProtocol === WEBDRIVER_PROTOCOL) {
            const windowIds = await this._session.getWindowHandles();

            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            const incognitoWindowId = windowIds.find(id => id.includes((page.target() as any)._targetId));

            await Promise.all([this._session.switchToWindow(incognitoWindowId!), page.bringToFront()]);
        }

        if (this._session.isBidi) {
            return;
        }

        for (const ctx of browserCtxs) {
            if (ctx.isIncognito()) {
                await ctx.close();
                continue;
            }

            for (const page of await ctx.pages()) {
                await page.close();
            }
        }
    }

    protected async _performCdpIsolation(sessionOpts: SessionOptions["sessionOpts"]): Promise<void> {
        ensure(this._session, BROWSER_SESSION_HINT);
        ensure(this._cdp, CDP_CONNECTION_HINT);

        const session = this._session;
        const cdpTarget = this._cdp.target;
        const [browserContextIds, currentTargets, browserContextId] = await Promise.all([
            cdpTarget.getBrowserContexts().then(res => res.browserContextIds),
            cdpTarget.getTargets().then(res => res.targetInfos),
            cdpTarget.createBrowserContext().then(res => res.browserContextId),
        ]);
        const incognitoWindowId = await cdpTarget.createTarget({ browserContextId }).then(res => res.targetId);

        const switchWindowPromise =
            sessionOpts?.automationProtocol === WEBDRIVER_PROTOCOL
                ? session
                      .getWindowHandles()
                      .then(ids => session.switchToWindow(ids.find(id => id.includes(incognitoWindowId)) as string))
                : null;

        const browserContextIdsToClose = browserContextIds.filter(id => id !== browserContextId);

        await Promise.all([
            switchWindowPromise,
            cdpTarget.activateTarget(incognitoWindowId),
            ...browserContextIdsToClose.map(contextId => cdpTarget.disposeBrowserContext(contextId)),
            ...currentTargets.map(target => cdpTarget.closeTarget(target.targetId).catch(() => {})),
        ]);

        const { sessionId } = await cdpTarget.attachToTarget(incognitoWindowId);
        // Important for chrome older than ~133, because otherwise "focus" states on the page will be lost in
        // headful mode, with isolation=true and resetCursor=false.
        try {
            await this._cdp.page.bringToFront(sessionId);
        } finally {
            await cdpTarget.detachFromTarget(sessionId).catch(() => {});
        }
    }

    protected async _performIsolation({
        sessionCaps,
        sessionOpts,
    }: Pick<SessionOptions, "sessionCaps" | "sessionOpts">): Promise<void> {
        ensure(this._session, BROWSER_SESSION_HINT);
        if (!this._config.isolation) {
            return;
        }

        const {
            browserName,
            browserVersion = "",
            version = "",
        } = (sessionCaps as SessionOptions["sessionCaps"] & { version?: string }) || {};
        if (!isSupportIsolation(browserName!, browserVersion)) {
            logger.warn(
                `WARN: test isolation works only with chrome@${MIN_CHROME_VERSION_SUPPORT_ISOLATION} and higher, ` +
                    `but got ${browserName}@${browserVersion || version}`,
            );
            return;
        }

        if (this._session.isBidi) {
            return this._performBidiIsolation(sessionOpts);
        } else if (this._cdp) {
            return this._performCdpIsolation(sessionOpts);
        } else {
            logger.warn("Unable to get CDP endpoint, skip performing isolation");
        }
    }

    protected async _prepareSession(): Promise<void> {
        await this._setOrientation(this.config.orientation);
        await this._setWindowSize(this.config.windowSize);
    }

    protected async _setOrientation(orientation: string | null): Promise<void> {
        if (orientation) {
            ensure(this._session, BROWSER_SESSION_HINT);
            await this._session.setOrientation(orientation);
        }
    }

    protected async _setWindowSize(
        size: { width: number; height: number } | `${number}x${number}` | null,
    ): Promise<void> {
        if (size) {
            ensure(this._session, BROWSER_SESSION_HINT);

            if (typeof size === "string") {
                const [width, height] = size.split("x").map(v => parseInt(v, 10));
                await this._session.setWindowSize(width, height);
            } else {
                await this._session.setWindowSize(size.width, size.height);
            }
        }
    }

    protected async _performCalibration(calibrator: Calibrator): Promise<void> {
        if (!this.config.calibrate || this._calibration) {
            return Promise.resolve();
        }

        return calibrator.calibrate(this).then(calibration => {
            this._calibration = calibration;
            this._camera.calibrate(calibration.viewportArea, calibration.screenshotSize);
        });
    }

    protected async _initBrowserSideUtils(): Promise<ClientBridge<typeof browserSideUtilsImplementation>> {
        return ClientBridge.create(this._session!, "browser-utils", {
            needsCompatLib: this._calibration?.needsCompatLib,
        }).then(clientBridge => (this._browserSideUtils = clientBridge));
    }

    _stubCommands(): void {
        if (!this._session) {
            return;
        }

        for (const commandName of this._session.commandList) {
            if (commandName === "deleteSession") {
                continue;
            }

            if (_.isFunction(this._session[commandName as keyof WebdriverIO.Browser])) {
                this._session.overwriteCommand(commandName as WebdriverIO.BrowserCommand, () => {});
            }
        }
    }

    get meta(): Record<string, unknown> {
        return this._meta;
    }

    get tags(): string[] {
        return [...this._tags];
    }

    get cdp(): CDP | null {
        return this._cdp;
    }

    get camera(): Camera {
        return this._camera;
    }
}
