import { inspect } from "node:util";
import path from "path";
import fs from "fs";
import makeDebug from "debug";
import { ClientBridgeError } from "./error";
import { WdioBrowser } from "../../types";

const debug = makeDebug("testplane:client-bridge");

const bundlesCache: Record<string, string> = {};

type MissingScript = { isClientScriptNotInjected: true };

const isMissingScript = (result: unknown): result is MissingScript =>
    typeof result === "object" &&
    result !== null &&
    "isClientScriptNotInjected" in result &&
    result.isClientScriptNotInjected === true;

export type ClientBridgeArgument<T> = T extends Element
    ? WebdriverIO.Element
    : T extends object
      ? { [K in keyof T]: ClientBridgeArgument<T[K]> }
      : T;

interface Browser {
    execute: <R>(command: string, ...args: unknown[]) => Promise<R>;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export class ClientBridge<T extends Record<string, (...args: any[]) => any>> {
    private _browser: Browser;
    private _script: string;
    private _namespace: string;

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    static async create<T extends Record<string, (...args: any[]) => any>>(
        browser: Browser,
        namespace: string,
        opts: { needsCompatLib?: boolean },
    ): Promise<ClientBridge<T>> {
        const needsCompatLib = opts?.needsCompatLib ?? false;
        const scriptFileName = needsCompatLib ? "bundle.compat.js" : "bundle.native.js";
        const scriptFilePath = path.join(__dirname, "..", "client-scripts", namespace, "build", scriptFileName);

        let debugBrowserId = "";
        if (debug.enabled) {
            debugBrowserId = `${(browser as WdioBrowser)?.capabilities?.browserName} ${
                (browser as WdioBrowser)?.capabilities?.browserVersion
            }:${(browser as WdioBrowser)?.sessionId}`;
        }

        if (bundlesCache[scriptFilePath]) {
            debug(
                `creating ClientBridge with cached script for namespace ${namespace} at ${scriptFilePath} for browser ${debugBrowserId}`,
            );
            return new ClientBridge(browser, bundlesCache[scriptFilePath], namespace);
        }

        const bundle = await fs.promises.readFile(scriptFilePath, { encoding: "utf8" });
        bundlesCache[scriptFilePath] = bundle;

        debug(
            `creating ClientBridge with new script for namespace ${namespace} at ${scriptFilePath} for browser ${debugBrowserId}`,
        );

        return new this(browser, bundle, namespace);
    }

    constructor(browser: Browser, script: string, namespace: string) {
        this._browser = browser;
        this._script = script;
        this._namespace = namespace;
    }

    /** Set `injectScript` to send the bundle up front, e.g. after navigation. Installed namespaces are reused. */
    async call<K extends keyof T>(
        name: K,
        args: ClientBridgeArgument<Parameters<T[K]>>,
        { injectScript = false }: { injectScript?: boolean } = {},
    ): Promise<ReturnType<T[K]>> {
        const method = `${this._namespace}.${String(name)}`;

        try {
            let result = await this._execute(name, args, injectScript);

            if (!injectScript && isMissingScript(result)) {
                result = await this._execute(name, args, true);
            }

            if (isMissingScript(result)) {
                throw new Error("Unable to inject client script");
            }

            if (debug.enabled) {
                debug(` < result for ${method}: ${inspect(result, { depth: null })}`);
            }

            return result;
        } catch (e) {
            throw new ClientBridgeError(
                `Failed to call command ${method} due to error: ${(e as Error)?.message ?? "Unknown error"}`,
                { cause: e },
            );
        }
    }

    private _execute<K extends keyof T>(
        name: K,
        args: unknown[],
        injectScript: boolean,
    ): Promise<ReturnType<T[K]> | MissingScript> {
        const namespace = JSON.stringify(this._namespace);
        const target = `__geminiCore[${namespace}]`;
        const missing = `typeof __geminiCore === "undefined" || !__geminiCore || !${target}`;
        const method = `${target}[${JSON.stringify(String(name))}]`;

        // The bundle expects the namespace in arguments[0]. Keep the method's arguments intact.
        const inject = injectScript
            ? `if (${missing}) { (function () {\n${this._script}\n}).call(this, ${namespace}); }\n`
            : "";
        const command = `return ${missing} ? {isClientScriptNotInjected: true} : ${method}.apply(${target}, arguments);`;

        debug(" > calling %s%s", method, injectScript ? " with inline injection" : "");
        return this._browser.execute(inject + command, ...args);
    }
}
