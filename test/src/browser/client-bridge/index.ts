import fs from "fs";
import vm from "node:vm";
import path from "path";
import sinon from "sinon";
import type { SinonStub } from "sinon";
import { ClientBridge } from "src/browser/client-bridge";
import { ClientBridgeError } from "src/browser/client-bridge/error";

const NAMESPACE = "screen-shooter";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyFnRecord = Record<string, (...args: any[]) => any>;

describe("ClientBridge", () => {
    const sandbox = sinon.createSandbox();

    let browser: { execute: SinonStub };

    beforeEach(() => {
        browser = { execute: sandbox.stub() };
    });

    afterEach(() => sandbox.restore());

    describe("call", () => {
        const script = `
            globalThis.__geminiCore = globalThis.__geminiCore || {};
            globalThis.__geminiCore[arguments[0]] = { example: example };
        `;

        let bridge: ClientBridge<AnyFnRecord>;
        let context: vm.Context;
        let example: SinonStub;

        beforeEach(() => {
            example = sandbox.stub().returns("result");
            context = vm.createContext({ example });
            browser.execute.callsFake((command: string, ...args: unknown[]) =>
                vm.compileFunction(command, [], { parsingContext: context })(...args),
            );
            bridge = new ClientBridge(browser, script, NAMESPACE);
        });

        it("should send the bundle only if needed and call the method in the same execute", async () => {
            const result = await bridge.call("example", [1, "two"]);

            assert.equal(result, "result");
            assert.calledTwice(browser.execute);
            assert.notInclude(browser.execute.firstCall.args[0], script);
            assert.include(browser.execute.secondCall.args[0], script);
            assert.calledOnceWithExactly(example, 1, "two");
            assert.calledOn(example, context.__geminiCore[NAMESPACE]);
        });

        it("should call an installed method without sending the bundle or adding arguments", async () => {
            context.__geminiCore = { [NAMESPACE]: { example } };
            example.returns(undefined);

            assert.isUndefined(await bridge.call("example", []));

            assert.calledOnce(browser.execute);
            assert.notInclude(browser.execute.firstCall.args[0], script);
            assert.calledOnceWithExactly(example);
        });

        it("should pass nested WebdriverIO elements to execute", async () => {
            type BrowserApi = {
                example: (target: Element, opts: { targets: Array<string | Element> }) => void;
            };

            const element = { elementId: "element-id" } as WebdriverIO.Element;
            const typedBridge = new ClientBridge<BrowserApi>(browser, script, NAMESPACE);

            await typedBridge.call("example", [element, { targets: [".selector", element] }]);

            for (const call of browser.execute.getCalls()) {
                assert.strictEqual(call.args[1], element);
                assert.strictEqual(call.args[2].targets[1], element);
            }
        });

        it("should inject inline with the original arguments and receiver in one execute", async () => {
            const result = await bridge.call("example", ["value", 2], { injectScript: true });

            assert.equal(result, "result");
            assert.calledOnce(browser.execute);
            assert.calledOnceWithExactly(example, "value", 2);
            assert.calledOn(example, context.__geminiCore[NAMESPACE]);
        });

        it("should reuse an installed namespace even when the bundle is sent again", async () => {
            await bridge.call("example", [], { injectScript: true });
            const installed = context.__geminiCore[NAMESPACE];

            await bridge.call("example", [], { injectScript: true });

            assert.strictEqual(context.__geminiCore[NAMESPACE], installed);
            assert.calledTwice(example);
            assert.calledTwice(browser.execute);
        });

        it("should share the same namespace when two calls find it missing", async () => {
            await Promise.all([bridge.call("example", [1]), bridge.call("example", [2])]);

            assert.calledTwice(example);
            assert.strictEqual(example.firstCall.thisValue, example.secondCall.thisValue);
        });

        it("should inject again after navigating to a new document", async () => {
            await bridge.call("example", [], { injectScript: true });
            context = vm.createContext({ example });
            await bridge.call("example", [], { injectScript: true });

            assert.calledTwice(example);
            assert.calledTwice(browser.execute);
        });

        it("should preserve other namespaces when injecting", async () => {
            const other = { example: "other" };
            context.__geminiCore = { other };

            await bridge.call("example", [], { injectScript: true });

            assert.strictEqual(context.__geminiCore.other, other);
        });

        it("should use namespace and method names as literal keys", async () => {
            const namespace = "a'quoted\"namespace";
            bridge = new ClientBridge(browser, script, namespace);
            context.__geminiCore = { [namespace]: { "some-method": example } };

            await bridge.call("some-method", []);

            assert.calledOnceWithExactly(example);
            assert.calledOnce(browser.execute);
        });

        it("should not replace an installed namespace when a method is missing", async () => {
            context.__geminiCore = { [NAMESPACE]: {} };

            await assert.isRejected(bridge.call("example", []), ClientBridgeError);
            assert.calledOnce(browser.execute);
            assert.notCalled(example);
        });

        it("should not retry a failed execute", async () => {
            browser.execute.rejects(new Error("session lost"));

            await assert.isRejected(bridge.call("example", []), ClientBridgeError, "session lost");
            assert.calledOnce(browser.execute);
        });

        for (const injectScript of [false, true]) {
            describe(injectScript ? "with inline injection" : "with injection on demand", () => {
                const expectedCalls = injectScript ? 1 : 2;

                it("should stop if the bundle does not install its namespace", async () => {
                    bridge = new ClientBridge(browser, "", NAMESPACE);

                    await assert.isRejected(
                        bridge.call("example", [], { injectScript }),
                        ClientBridgeError,
                        "Unable to inject client script",
                    );
                    assert.callCount(browser.execute, expectedCalls);
                });

                it("should preserve an injection error without calling the method", async () => {
                    bridge = new ClientBridge(browser, 'throw new Error("injection failed")', NAMESPACE);

                    await assert.isRejected(
                        bridge.call("example", [], { injectScript }),
                        ClientBridgeError,
                        "injection failed",
                    );
                    assert.callCount(browser.execute, expectedCalls);
                    assert.notCalled(example);
                });

                it("should preserve a method error without retrying the method", async () => {
                    example.throws(new Error("method failed"));

                    await assert.isRejected(
                        bridge.call("example", [], { injectScript }),
                        ClientBridgeError,
                        "method failed",
                    );
                    assert.callCount(browser.execute, expectedCalls);
                    assert.calledOnce(example);
                });

                it("should preserve the transport error as the cause without retrying execute", async () => {
                    const error = new Error("session lost");
                    browser.execute.onCall(expectedCalls - 1).rejects(error);

                    try {
                        await bridge.call("example", [], { injectScript });
                        assert.fail("Expected ClientBridgeError");
                    } catch (e) {
                        assert.instanceOf(e, ClientBridgeError);
                        assert.strictEqual((e as Error).cause, error);
                    }
                    assert.callCount(browser.execute, expectedCalls);
                });
            });
        }
    });

    describe("create", () => {
        beforeEach(() => {
            sandbox.stub(fs.promises, "readFile").resolves("script content");
        });

        it("should not poison cache between different namespaces", async () => {
            const modulePath = require.resolve("src/browser/client-bridge");
            // This is needed to clear the cache of the client-bridge module
            delete require.cache[modulePath];
            /* eslint-disable @typescript-eslint/no-var-requires */
            const { ClientBridge: IsolatedClientBridge } =
                require("src/browser/client-bridge") as typeof import("src/browser/client-bridge");
            /* eslint-enable @typescript-eslint/no-var-requires */

            const readFileStub = fs.promises.readFile as unknown as SinonStub;
            readFileStub.callsFake(async (filePath: fs.PathOrFileDescriptor) => {
                const normalizedPath = String(filePath);

                if (normalizedPath.includes(`${path.sep}screen-shooter${path.sep}`)) {
                    return "screen-shooter script";
                }

                if (normalizedPath.includes(`${path.sep}browser-utils${path.sep}`)) {
                    return "browser-utils script";
                }

                throw new Error(`Unexpected bundle path: ${normalizedPath}`);
            });

            const screenShooterBridge = await IsolatedClientBridge.create(browser, "screen-shooter", {});
            const browserUtilsBridge = await IsolatedClientBridge.create(browser, "browser-utils", {});

            assert.equal((screenShooterBridge as unknown as { _script: string })._script, "screen-shooter script");
            assert.equal((browserUtilsBridge as unknown as { _script: string })._script, "browser-utils script");
            assert.calledTwice(readFileStub);
        });

        it("should read native bundle by default", async () => {
            const readFileStub = fs.promises.readFile as unknown as SinonStub;
            const result = await ClientBridge.create(browser, NAMESPACE, {});

            assert.equal(path.basename(readFileStub.firstCall.args[0]), "bundle.native.js");
            assert.instanceOf(result, ClientBridge);
        });

        it("should read compat bundle when needsCompatLib is true", async () => {
            const readFileStub = fs.promises.readFile as unknown as SinonStub;
            const result = await ClientBridge.create(browser, NAMESPACE, { needsCompatLib: true });

            assert.equal(path.basename(readFileStub.firstCall.args[0]), "bundle.compat.js");
            assert.instanceOf(result, ClientBridge);
        });
    });
});
