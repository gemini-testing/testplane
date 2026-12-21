import { registerHooks } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { resolveModule } from "local-pkg";
import type Mocha from "mocha";

type EsmDecorator = (url: URL) => string;

// @types/mocha does not expose Mocha 12's full file-loading API.
interface FileLoadingMocha extends Pick<Mocha, "files" | "suite"> {
    loadFiles(): void;
    loadFilesAsync(options: { esmDecorator: EsmDecorator }): Promise<void>;
    lazyLoadFiles(enable: boolean): void;
}

// Our CommonJS build lowers import() to require(); Mocha's helpers preserve native import().
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { doImport, requireOrImport } = require("mocha/lib/nodejs/esm-utils.cjs") as {
    doImport(url: string): Promise<{ default?: unknown }>;
    requireOrImport(file: string, esmDecorator: EsmDecorator): Promise<unknown>;
};

const requireCommonJS = Symbol("load CommonJS with its require hooks");
const linkErrorCodes = new Set([
    "ERR_MODULE_NOT_FOUND",
    "ERR_UNKNOWN_FILE_EXTENSION",
    "ERR_UNSUPPORTED_DIR_IMPORT",
    "ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX",
]);

function hasLinkErrorCode(error: unknown): error is { code: string; message?: unknown; url?: unknown } {
    return (
        typeof error === "object" &&
        error !== null &&
        "code" in error &&
        typeof error.code === "string" &&
        linkErrorCodes.has(error.code)
    );
}

/** Retry through require hooks only before evaluation, so a failing test file never runs twice. */
async function shouldRetryWithRequire(url: string, error: unknown): Promise<boolean> {
    if (error instanceof Error && requireCommonJS in error && error[requireCommonJS] === true) return true;
    if (!hasLinkErrorCode(error)) return false;

    // The deliberately missing export lets Node link the test's dependencies without running it.
    // Only a static dependency failure reproduces the original error during this probe.
    const probe = `import { missing } from "data:text/javascript,"; import ${JSON.stringify(url)};`;
    try {
        await doImport(`data:text/javascript,${encodeURIComponent(probe)}`);
    } catch (linkError) {
        if (!hasLinkErrorCode(linkError) || linkError.code !== error.code || linkError.message !== error.message) {
            return false;
        }

        // Bare package aliases have no URL; a registered require hook may still resolve them.
        const missingUrl = linkError.url;
        if (!missingUrl) return true;
        return (
            (typeof missingUrl === "string" || missingUrl instanceof URL) &&
            Boolean(resolveModule(fileURLToPath(missingUrl)))
        );
    }
    return false;
}

async function loadFile(file: string, esmDecorator: EsmDecorator, profileModules: boolean): Promise<unknown> {
    if (file.endsWith(".mjs")) return requireOrImport(file, esmDecorator);
    if (/\.(?:cjs|cts)$/.test(file)) return require(file);

    const url = esmDecorator(pathToFileURL(require.resolve(file)));
    // Node 22 imports CommonJS through the ESM loader when a profiler load hook is installed.
    // Let Node determine the format, but keep the normal require path for CJS evaluation spans.
    const hook = profileModules
        ? registerHooks?.({
              load(id, context, next) {
                  const result = next(id, context);
                  if (id === url && result.format?.startsWith("commonjs")) {
                      throw Object.assign(new Error("Load CommonJS with its require hooks"), {
                          [requireCommonJS]: true,
                      });
                  }
                  return result;
              },
          })
        : undefined;
    try {
        const namespace = await doImport(url);
        return namespace.default ?? namespace;
    } catch (error) {
        if (!(await shouldRetryWithRequire(url, error))) throw error;
    } finally {
        hook?.deregister();
    }
    return require(file);
}

export async function loadFiles(
    mocha: FileLoadingMocha,
    esmDecorator: EsmDecorator,
    profileModules = false,
): Promise<void> {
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
