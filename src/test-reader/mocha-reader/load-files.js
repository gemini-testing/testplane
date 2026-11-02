"use strict";

const path = require("node:path");
const { registerHooks } = require("node:module");
const { pathToFileURL, fileURLToPath } = require("node:url");
const { resolveModule } = require("local-pkg");
// Our CommonJS build lowers import() to require(); Mocha preserves native import().
const { doImport, requireOrImport } = require("mocha/lib/nodejs/esm-utils.cjs");

const requireCommonJS = Symbol("load CommonJS with its require hooks");
const linkErrors = new Set([
    "ERR_MODULE_NOT_FOUND",
    "ERR_UNKNOWN_FILE_EXTENSION",
    "ERR_UNSUPPORTED_DIR_IMPORT",
    "ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX",
]);

async function failedToLink(url, error) {
    if (!linkErrors.has(error?.code)) return false;

    // The missing export prevents evaluation. A static dependency error is reproduced;
    // a failing dynamic import or a resolution-shaped error thrown by user code is not.
    const probe = `import { missing } from "data:text/javascript,"; import ${JSON.stringify(url)};`;
    try {
        await doImport(`data:text/javascript,${encodeURIComponent(probe)}`);
    } catch (linkError) {
        return (
            linkError?.code === error.code &&
            linkError.message === error.message &&
            // Bare package aliases have no URL; a registered require hook may still resolve them.
            (!linkError.url || Boolean(resolveModule(fileURLToPath(linkError.url))))
        );
    }
    return false;
}

async function loadFile(file, esmDecorator, profileModules) {
    if (file.endsWith(".mjs")) return requireOrImport(file, esmDecorator);
    if (/\.(?:cjs|cts)$/.test(file)) return require(file);

    const url = esmDecorator(pathToFileURL(require.resolve(file)));
    // Node 22 imports CommonJS through the ESM loader when a profiler load hook is installed.
    // Let Node determine the format, but keep the normal require path for CJS evaluation spans.
    const hook = profileModules
        ? registerHooks?.({
              load(id, context, next) {
                  const result = next(id, context);
                  if (id === url && result.format?.startsWith("commonjs")) throw requireCommonJS;
                  return result;
              },
          })
        : undefined;
    try {
        const namespace = await doImport(url);
        return namespace.default ?? namespace;
    } catch (error) {
        if (error !== requireCommonJS && !(await failedToLink(url, error))) throw error;
    } finally {
        hook?.deregister();
    }
    return require(file);
}

async function loadFiles(mocha, esmDecorator, profileModules) {
    if (mocha.files.every(file => file.endsWith(".mjs"))) return mocha.loadFilesAsync({ esmDecorator });
    if (mocha.files.every(file => /\.(?:cjs|cts)$/.test(file))) return mocha.loadFiles();

    // Mocha 12's require-first path bypasses the decorated URL for .js/.ts ESM and retries
    // ordinary user errors. Keep the same file events while choosing the loader before evaluation.
    mocha.lazyLoadFiles(true);
    for (const file of mocha.files) {
        mocha.suite.emit("pre-require", global, file, mocha);
        const testModule = await loadFile(path.resolve(file), esmDecorator, profileModules);
        mocha.suite.emit("require", testModule, file, mocha);
        mocha.suite.emit("post-require", global, file, mocha);
    }
}

module.exports = { loadFiles };
