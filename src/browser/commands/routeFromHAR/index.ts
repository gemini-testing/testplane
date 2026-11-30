import micromatch from "micromatch";
import type { CDP } from "../../cdp";
import type { FetchEvents } from "../../cdp/domains/fetch";
import type { TargetEvents } from "../../cdp/domains/target";
import type { CDPSessionId } from "../../cdp/types";
import type { ExistingBrowser } from "../../existing-browser";
import * as logger from "../../../utils/logger";
import { findResponse, loadHAR } from "./har";

export interface RouteFromHAROptions {
    url?: string | RegExp;
    notFound?: "abort" | "fallback";
}

type ReplayBrowser = Pick<ExistingBrowser, "publicAPI" | "cdp" | "markAsBroken">;
type StopReplay = () => Promise<void>;

function makeUrlMatcher(url: RouteFromHAROptions["url"]): (value: string) => boolean {
    if (url === undefined) {
        return () => true;
    }
    if (typeof url === "string") {
        return micromatch.matcher(url, { dot: true });
    }
    const pattern = new RegExp(url);
    return value => {
        pattern.lastIndex = 0;
        return pattern.test(value);
    };
}

async function readRequestBody(
    cdp: CDP,
    sessionId: CDPSessionId,
    { request, networkId }: FetchEvents["requestPaused"],
): Promise<Buffer | undefined> {
    const chunks = request.postDataEntries;
    if (chunks?.length && chunks.every(({ bytes }) => bytes !== undefined)) {
        return Buffer.concat(chunks.map(({ bytes }) => Buffer.from(bytes!, "base64")));
    }
    if (request.postData !== undefined) {
        return Buffer.from(request.postData);
    }
    if (!request.hasPostData) {
        return Buffer.alloc(0);
    }
    if (networkId) {
        const result = await cdp.network.getRequestPostData(sessionId, networkId).catch(() => undefined);
        return result && Buffer.from(result.postData);
    }
    return undefined;
}

async function startReplay(
    browser: ReplayBrowser,
    harPath: string,
    { url, notFound = "abort" }: RouteFromHAROptions,
): Promise<StopReplay> {
    if (notFound !== "abort" && notFound !== "fallback") {
        throw new Error('routeFromHAR: notFound must be "abort" or "fallback"');
    }
    const { cdp, publicAPI } = browser;
    if (!cdp) {
        throw new Error("routeFromHAR requires a Chromium browser with a Chrome DevTools Protocol connection");
    }

    const matchesUrl = makeUrlMatcher(url);
    const entries = await loadHAR(harPath);
    const windowId = await publicAPI.getWindowHandle();
    const { sessionId } = await cdp.target.attachToTarget(windowId.replace(/^CDwindow-/, ""));
    let attached = true;

    const replayRequest = async (event: FetchEvents["requestPaused"]): Promise<void> => {
        const { request, requestId } = event;
        if (!matchesUrl(request.url)) {
            return cdp.fetch.continueRequest(sessionId, { requestId });
        }

        const candidates = entries.get(`${request.method} ${request.url}`);
        const body = candidates && (await readRequestBody(cdp, sessionId, event));
        const response = candidates && body && findResponse(candidates, request.headers, body);
        if (response) {
            return cdp.fetch.fulfillRequest(sessionId, { requestId, ...response });
        }
        if (notFound === "fallback") {
            return cdp.fetch.continueRequest(sessionId, { requestId });
        }
        return cdp.fetch.failRequest(sessionId, { requestId, reason: "Aborted" });
    };

    const onRequest = async (event: FetchEvents["requestPaused"], eventSessionId?: CDPSessionId): Promise<void> => {
        if (eventSessionId !== sessionId) {
            return;
        }
        try {
            await replayRequest(event);
        } catch (error) {
            if (attached) {
                await cdp.fetch
                    .failRequest(sessionId, { requestId: event.requestId, reason: "Failed" })
                    .catch(() => {});
                logger.warn("routeFromHAR could not replay a request", error);
            }
        }
    };

    const onDetached = ({ sessionId: detachedId }: TargetEvents["detachedFromTarget"]): void => {
        if (detachedId === sessionId) {
            attached = false;
        }
    };

    const stop = async (): Promise<void> => {
        try {
            if (attached) {
                await cdp.target.detachFromTarget(sessionId);
            }
        } catch (error) {
            if (attached) {
                throw error;
            }
        } finally {
            attached = false;
            cdp.fetch.off("requestPaused", onRequest);
            cdp.target.off("detachedFromTarget", onDetached);
        }
    };

    cdp.fetch.on("requestPaused", onRequest);
    cdp.target.on("detachedFromTarget", onDetached);
    try {
        await cdp.fetch.enable(sessionId, {
            patterns: [{ urlPattern: "http://*" }, { urlPattern: "https://*" }],
        });
    } catch (error) {
        await stop().catch(cleanupError => {
            browser.markAsBroken();
            logger.warn("Could not detach the failed HAR replay session", cleanupError);
        });
        throw error;
    }
    return stop;
}

export function addRouteFromHARCommand(browser: ReplayBrowser): StopReplay {
    let replay: Promise<StopReplay> | undefined;
    let stopping: Promise<void> | undefined;

    browser.publicAPI.addCommand(
        "routeFromHAR",
        async (harPath: string, options: RouteFromHAROptions = {}): Promise<void> => {
            if (stopping) {
                throw new Error("routeFromHAR cannot start after the browser has been released");
            }
            if (replay) {
                throw new Error("routeFromHAR is already active in this browser");
            }
            replay = startReplay(browser, harPath, options);
            try {
                await replay;
            } catch (error) {
                replay = undefined;
                throw error;
            }
        },
    );

    return (): Promise<void> => {
        if (!stopping) {
            const activeReplay = replay;
            replay = undefined;
            stopping =
                activeReplay?.then(
                    stop => stop(),
                    () => undefined,
                ) ?? Promise.resolve();
        }
        return stopping;
    };
}
