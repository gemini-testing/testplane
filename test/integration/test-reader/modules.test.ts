import { strict as assert } from "node:assert";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { register } from "tsconfig-paths";
import Testplane from "../../../src";

describe("test file loading", () => {
    let directory: string;
    let testplane: Testplane;

    beforeEach(async () => {
        directory = await fs.mkdtemp(path.join(os.tmpdir(), "testplane modules #"));
        testplane = await Testplane.create({
            system: { fileExtensions: [".js", ".ts", ".cjs"] },
            browsers: { chrome: { desiredCapabilities: { browserName: "chrome" } } },
        });
    });

    afterEach(() => fs.rm(directory, { recursive: true, force: true }));

    const write = (file: string, source: string): Promise<void> => fs.writeFile(path.join(directory, file), source);
    const read = async (file: string): Promise<string[]> =>
        (await testplane.readTests([path.join(directory, file)])).mapTests(test => test.title);

    it("reads native ES modules afresh and uses import conditions", async () => {
        await write(
            "package.json",
            JSON.stringify({
                name: "conditions",
                type: "module",
                exports: { import: "./title.mjs", require: "./title.cjs" },
            }),
        );
        await write("title.cjs", 'module.exports = "transformed";');
        await write("title.mjs", 'export default "native ESM";');
        await write("test.js", 'import title from "conditions"; it(title, () => {});');

        assert.deepEqual(await read("test.js"), ["native ESM"]);
        assert.deepEqual(await read("test.js"), ["native ESM"]);
    });

    it("loads bare aliases and extensionless imports through installed require hooks", async () => {
        await write("package.json", "{}");
        await write("helper.ts", 'export const title: string = "transformed";');
        await write("alias.js", 'import { title } from "@tests/helper"; it(title, () => {});');
        await write("relative.ts", 'import { title } from "./helper"; it(title, () => {});');
        const unregister = register({ baseUrl: directory, paths: { "@tests/*": ["*"] } });
        try {
            assert.deepEqual(await read("alias.js"), ["transformed"]);
            assert.deepEqual(await read("relative.ts"), ["transformed"]);
        } finally {
            unregister();
        }
    });

    it("does not retry an error raised during ES module evaluation", async () => {
        await write("package.json", '{"type":"module"}');
        await write("helper.js", "export default 1;");
        await write(
            "test.js",
            'import fs from "node:fs"; fs.appendFileSync(new URL("runs", import.meta.url), "x"); await import("./helper");',
        );
        await assert.rejects(read("test.js"), { code: "ERR_MODULE_NOT_FOUND" });
        assert.equal(await fs.readFile(path.join(directory, "runs"), "utf8"), "x");
    });
    it("does not evaluate a failing CommonJS test twice", async () => {
        await write(
            "test.cjs",
            'require("node:fs").appendFileSync(__filename + ".runs", "x"); throw Error("user failure");',
        );
        await assert.rejects(read("test.cjs"), { message: "user failure" });
        assert.equal(await fs.readFile(path.join(directory, "test.cjs.runs"), "utf8"), "x");
    });
});
