"use strict";

const { EventEmitter } = require("events");
const fs = require("fs/promises");
const os = require("os");
const path = require("path");
const { addRouteFromHARCommand } = require("src/browser/commands/routeFromHAR");

describe('"routeFromHAR" command', () => {
    const url = "https://example.test/api/call";
    const sessionId = "replay-session";
    const sandbox = sinon.createSandbox();
    let directory;
    let harPath;
    let cdp;
    let routeFromHAR;
    let stopReplay;

    beforeEach(async () => {
        directory = await fs.mkdtemp(path.join(os.tmpdir(), "testplane-har-"));
        harPath = path.join(directory, "network.har");

        const fetch = Object.assign(new EventEmitter(), {
            enable: sandbox.stub().resolves(),
            fulfillRequest: sandbox.stub().resolves(),
            failRequest: sandbox.stub().resolves(),
            continueRequest: sandbox.stub().resolves(),
        });
        const target = Object.assign(new EventEmitter(), {
            attachToTarget: sandbox.stub().resolves({ sessionId }),
            detachFromTarget: sandbox.stub().resolves(),
        });
        cdp = { fetch, target, network: { getRequestPostData: sandbox.stub() } };

        const publicAPI = {
            addCommand: sandbox.stub(),
            getWindowHandle: sandbox.stub().resolves("CDwindow-active"),
        };

        stopReplay = addRouteFromHARCommand({ publicAPI, cdp, markAsBroken: sandbox.stub() });
        [, routeFromHAR] = publicAPI.addCommand.firstCall.args;
    });

    afterEach(async () => {
        await stopReplay();
        await fs.rm(directory, { recursive: true, force: true });
        sandbox.restore();
    });

    const writeHAR = entries => fs.writeFile(harPath, JSON.stringify({ log: { entries } }));

    const sendRequest = async (request, networkId, eventSessionId = sessionId) => {
        cdp.fetch.emit(
            "requestPaused",
            { requestId: "request-id", request: { url, method: "GET", headers: {}, ...request }, networkId },
            eventSessionId,
        );
        await new Promise(resolve => setImmediate(resolve));
    };

    it("matches method and body, ranks by headers, and replays status, headers and bytes on every request", async () => {
        const responseHeaders = [
            { name: "Content-Type", value: "application/octet-stream" },
            { name: "Set-Cookie", value: "a=1" },
            { name: "Set-Cookie", value: "b=2" },
        ];
        const entries = [
            {
                request: { url, method: "GET" },
                response: { status: 200, content: { text: "GET" } },
            },
            ...["first", "second", "second"].map((text, index) => ({
                request: {
                    url,
                    method: "POST",
                    postData: { text },
                    headers: [{ name: "x-mode", value: index === 1 ? "other" : "replay" }],
                },
                response: {
                    status: 200 + index,
                    headers: responseHeaders,
                    content: { text: "AP8=", encoding: "base64" },
                },
            })),
        ];
        await writeHAR(entries);
        await routeFromHAR(harPath);
        assert.calledOnceWithExactly(cdp.target.attachToTarget, "active");

        const request = {
            method: "POST",
            headers: { "X-Mode": "replay" },
            postDataEntries: [{ bytes: Buffer.from("second").toString("base64") }],
        };
        await sendRequest(request);
        await sendRequest(request);

        assert.calledTwice(cdp.fetch.fulfillRequest);
        assert.alwaysCalledWithExactly(cdp.fetch.fulfillRequest, sessionId, {
            requestId: "request-id",
            responseCode: 202,
            responsePhrase: "Accepted",
            responseHeaders,
            body: "AP8=",
        });
        assert.notCalled(cdp.fetch.continueRequest);
    });

    it("continues requests outside the filter and aborts missing requests inside the filter by default", async () => {
        await writeHAR([]);
        await routeFromHAR(harPath, { url: "**/api/**" });

        await sendRequest({ url: "https://example.test/page" });
        await sendRequest({ url: `${url}?different=1` });
        await sendRequest({ url }, undefined, "another-session");

        assert.calledOnceWithExactly(cdp.fetch.continueRequest, sessionId, {
            requestId: "request-id",
        });
        assert.calledOnceWithExactly(cdp.fetch.failRequest, sessionId, {
            requestId: "request-id",
            reason: "Aborted",
        });
    });

    it("reads POST data from the network event and falls through when the body does not match", async () => {
        await writeHAR([
            { request: { url, method: "POST", postData: { text: "recorded" } }, response: { status: 200 } },
        ]);
        await routeFromHAR(harPath, { url: /\/api\//g, notFound: "fallback" });
        const request = { method: "POST", hasPostData: true };

        cdp.network.getRequestPostData.onFirstCall().resolves({ postData: "recorded" });
        cdp.network.getRequestPostData.onSecondCall().resolves({ postData: "different" });
        await sendRequest(request, "network-id");
        await sendRequest(request, "network-id");

        assert.calledTwice(cdp.network.getRequestPostData);
        assert.calledOnce(cdp.fetch.fulfillRequest);
        assert.calledOnce(cdp.fetch.continueRequest);
    });

    it("allows retry after a malformed archive and detaches the interception once on release", async () => {
        await fs.writeFile(harPath, '{"log": {}}');
        await assert.isRejected(routeFromHAR(harPath), "expected an array at log.entries");
        assert.notCalled(cdp.target.attachToTarget);

        await writeHAR([]);
        await routeFromHAR(harPath);
        await assert.isRejected(routeFromHAR(harPath), "already active");
        await Promise.all([stopReplay(), stopReplay()]);

        assert.calledOnceWithExactly(cdp.target.detachFromTarget, sessionId);
        assert.equal(cdp.fetch.listenerCount("requestPaused"), 0);
        assert.equal(cdp.target.listenerCount("detachedFromTarget"), 0);
    });

    it("detaches a session and removes listeners if enabling interception fails", async () => {
        await writeHAR([]);
        cdp.fetch.enable.rejects(new Error("Fetch is unavailable"));

        await assert.isRejected(routeFromHAR(harPath), "Fetch is unavailable");

        assert.calledOnceWithExactly(cdp.target.detachFromTarget, sessionId);
        assert.equal(cdp.fetch.listenerCount("requestPaused"), 0);
        assert.equal(cdp.target.listenerCount("detachedFromTarget"), 0);
    });
});
