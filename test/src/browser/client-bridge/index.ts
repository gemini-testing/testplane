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
    let script: string;
    let bridge: ClientBridge<AnyFnRecord>;

    beforeEach(() => {
        browser = { execute: sandbox.stub().resolves({}) };
        script = "exampleScript()";
        bridge = new ClientBridge(browser, script, NAMESPACE);
    });

    afterEach(() => sandbox.restore());

    describe("call", () => {
        const CALL = `__geminiCore['${NAMESPACE}'].example.apply(__geminiCore['${NAMESPACE}'], arguments)`;

        it("should try to call a method on __geminiCore namespace", () => {
            return bridge
                .call("example", [1, "two"])
                .then(() => assert.calledWith(browser.execute, sinon.match(CALL), 1, "two"));
        });

        it("should allow to not specify the arguments", () => {
            return bridge.call("example", []).then(() => assert.calledWith(browser.execute, sinon.match(CALL)));
        });

        it("should pass nested WebdriverIO elements to execute", async () => {
            type BrowserApi = {
                example: (target: Element, opts: { targets: Array<string | Element> }) => void;
            };

            const element = { elementId: "element-id" } as WebdriverIO.Element;
            const typedBridge = new ClientBridge<BrowserApi>(browser, script, NAMESPACE);

            await typedBridge.call("example", [element, { targets: [".selector", element] }]);

            assert.strictEqual(browser.execute.firstCall.args[1], element);
            assert.strictEqual(browser.execute.firstCall.args[2].targets[1], element);
        });

        it("should return what execute returns if succeeded", () => {
            browser.execute.returns(Promise.resolve("result"));

            return assert.becomes(bridge.call("example", []), "result");
        });

        it("should reject if execute returns unexpected error", () => {
            const message = "Something happened";

            browser.execute.rejects(new Error(message));

            return assert.isRejected(bridge.call("example", []), ClientBridgeError, message);
        });

        it("should not attempt to call execute a second time if it returns unexpected error", () => {
            browser.execute.rejects(new Error("bla"));

            return assert.isRejected(bridge.call("example", [])).then(() => assert.calledOnce(browser.execute));
        });

        describe("with inline injection", () => {
            let context: Record<string, unknown>;

            beforeEach(() => {
                context = vm.createContext({ injections: 0, calls: 0 });
                script = `
                    injections++;
                    globalThis.__geminiCore = globalThis.__geminiCore || {};
                    globalThis.__geminiCore[arguments[0]] = {
                        example: function (value) {
                            calls++;
                            return { value: value, receiver: this === globalThis.__geminiCore[arguments[1]] };
                        }
                    };
                `;
                bridge = new ClientBridge(browser, script, NAMESPACE);
                browser.execute.callsFake((command: string, ...args: unknown[]) => {
                    context.args = args;
                    return vm.runInContext(
                        `(function () {
${command}
}).apply(null, args)`,
                        context,
                    );
                });
            });

            it("should inject and call with the original arguments and receiver in one execute", async () => {
                const result = await bridge.call("example", ["value", NAMESPACE], { injectScript: true });

                assert.deepEqual(result, { value: "value", receiver: true });
                assert.calledOnce(browser.execute);
            });

            it("should reuse an injected namespace on repeated calls", async () => {
                await bridge.call("example", [1, NAMESPACE], { injectScript: true });
                const result = await bridge.call("example", [2, NAMESPACE], { injectScript: true });

                assert.equal(result.value, 2);
                assert.equal(context.injections, 1);
                assert.equal(context.calls, 2);
                assert.calledTwice(browser.execute);
            });

            it("should inject again after navigating to a new document", async () => {
                await bridge.call("example", [1, NAMESPACE], { injectScript: true });
                context = vm.createContext({ injections: 0, calls: 0 });
                const result = await bridge.call("example", [2, NAMESPACE], { injectScript: true });

                assert.equal(result.value, 2);
                assert.calledTwice(browser.execute);
            });

            it("should preserve other namespaces when injecting", async () => {
                const other = { example: "other" };
                context.__geminiCore = { other };

                await bridge.call("example", [1, NAMESPACE], { injectScript: true });

                assert.strictEqual((context.__geminiCore as Record<string, unknown>).other, other);
            });

            it("should fail once if the bundle does not install its namespace", async () => {
                bridge = new ClientBridge(browser, "", NAMESPACE);

                await assert.isRejected(
                    bridge.call("example", [], { injectScript: true }),
                    ClientBridgeError,
                    "Unable to inject client script",
                );
                assert.calledOnce(browser.execute);
            });

            for (const [phase, failingScript] of [
                ["injection", 'throw new Error("injection failed")'],
                [
                    "method",
                    `globalThis.__geminiCore = {
                    "${NAMESPACE}": { example: function () { calls++; throw new Error("method failed"); } }
                }`,
                ],
            ]) {
                it(`should preserve a ${phase} error without retrying the method`, async () => {
                    bridge = new ClientBridge(browser, failingScript, NAMESPACE);

                    await assert.isRejected(
                        bridge.call("example", [], { injectScript: true }),
                        ClientBridgeError,
                        `${phase} failed`,
                    );
                    assert.calledOnce(browser.execute);
                    assert.equal(context.calls, phase === "method" ? 1 : 0);
                });
            }

            it("should preserve the transport error as the cause without retrying execute", async () => {
                const error = new Error("session lost");
                browser.execute.rejects(error);

                try {
                    await bridge.call("example", [], { injectScript: true });
                    assert.fail("Expected ClientBridgeError");
                } catch (e) {
                    assert.instanceOf(e, ClientBridgeError);
                    assert.strictEqual((e as Error).cause, error);
                }
                assert.calledOnce(browser.execute);
            });
        });

        describe("if scripts were not injected", () => {
            let setupAsNonInjected: (finalResult?: unknown) => void;
            let performCall: () => Promise<unknown>;

            beforeEach(() => {
                setupAsNonInjected = (finalResult?: unknown): void => {
                    browser.execute
                        .onCall(0)
                        .resolves({ isClientScriptNotInjected: true }) // command call
                        .onCall(1)
                        .resolves() // inject call
                        .onCall(2)
                        .resolves(finalResult); // command call after inject
                };

                performCall = (): Promise<unknown> => bridge.call("example", []);
            });

            it("should try to inject scripts", () => {
                setupAsNonInjected();

                return performCall().then(() => assert.calledWith(browser.execute, script, NAMESPACE));
            });

            it("should try to call command again after inject", () => {
                setupAsNonInjected();

                return bridge.call("example", [1, "two"]).then(() => {
                    assert.calledThrice(browser.execute);
                    assert.include(browser.execute.firstCall.args[0], CALL);
                    assert.include(browser.execute.thirdCall.args[0], CALL);
                    assert.deepEqual(browser.execute.firstCall.args.slice(1), [1, "two"]);
                    assert.deepEqual(browser.execute.thirdCall.args.slice(1), [1, "two"]);
                });
            });

            it("should return result of the successful call", () => {
                setupAsNonInjected("success");

                return assert.becomes(performCall(), "success");
            });

            it("should fail if scripts failed to inject", () => {
                setupAsNonInjected({ isClientScriptNotInjected: true });

                return assert.isRejected(performCall(), ClientBridgeError);
            });
        });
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
