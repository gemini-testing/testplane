import { memoize } from "lodash";
import path from "node:path";
import { mergeSourceDependencies, readTestDependencies } from "./utils";
import type { Test } from "../../../types";
import type { NormalizedDependencies, SelectivityCompressionType } from "./types";

export class TestDependenciesReader {
    private readonly _selectivityTestsPath: string;
    private readonly _compression: SelectivityCompressionType;

    constructor(selectivityRootPath: string, compression: SelectivityCompressionType) {
        this._selectivityTestsPath = path.join(selectivityRootPath, "tests");
        this._compression = compression;
    }

    async getFor(test: Test): Promise<{ deps: NormalizedDependencies; browserIds: string[] }> {
        const testDeps = await readTestDependencies(this._selectivityTestsPath, test, this._compression);
        const browserIds: string[] = [];
        let deps: NormalizedDependencies = { css: [], js: [], modules: [], png: [] };

        for (const [browserId, scopes] of Object.entries(testDeps)) {
            const browserDeps = Object.values(scopes);

            if (!browserDeps.length) {
                continue;
            }

            browserIds.push(browserId);
            deps = mergeSourceDependencies(deps, browserDeps.reduce(mergeSourceDependencies));
        }

        return { deps, browserIds };
    }
}

export const getTestDependenciesReader = memoize(
    (selectivityRootPath: string, compression: SelectivityCompressionType): TestDependenciesReader => {
        return new TestDependenciesReader(selectivityRootPath, compression);
    },
    (selectivityRootPath, compression) => `${selectivityRootPath}#${compression}`,
);
