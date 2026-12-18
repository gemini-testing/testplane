import { createReportTiles } from "src/ml-diff/models/default@1/report-tiles";

describe("ML report tiles", () => {
    const width = 37;
    const height = 35;
    const reference = { width, height, data: Buffer.alloc(width * height * 4, 255) };
    const actual = { width, height, data: Buffer.from(reference.data) };

    actual.data[0] = 0;
    actual.data[actual.data.length - 2] = 0;

    it("falls back to just the changed tiles, including a partial tile at the image edge", () => {
        const tiles = createReportTiles(reference, actual);

        assert.deepEqual(tiles.toRects(), [
            { left: 0, top: 0, right: 31, bottom: 31 },
            { left: 32, top: 32, right: 36, bottom: 34 },
        ]);
    });

    it("deduplicates marks and reports them in reading order without unrelated changes", () => {
        const tiles = createReportTiles(reference, actual);

        tiles.mark(36, 34);
        tiles.mark(33, 1);
        tiles.mark(32, 32);

        assert.deepEqual(tiles.toRects(), [
            { left: 32, top: 0, right: 36, bottom: 31 },
            { left: 32, top: 32, right: 36, bottom: 34 },
        ]);
    });

    it("highlights only tiles with a significant change inside the detected shape", () => {
        const pixels = Buffer.from(actual.data);
        pixels[32 * 4] -= 1;
        const tiles = createReportTiles(reference, { ...actual, data: pixels });

        tiles.markArea({ left: 0, top: 0, right: 36, bottom: 10 });

        assert.deepEqual(tiles.toRects(), [{ left: 0, top: 0, right: 31, bottom: 31 }]);
    });
});
