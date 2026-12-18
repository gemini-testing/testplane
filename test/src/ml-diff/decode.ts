import { decodeScreenshot } from "src/ml-diff/decode";
import { convertRgbaToPng } from "src/utils/eight-bit-rgba-to-png";

describe("ML screenshot input", () => {
    it("reads opaque RGBA pixels from a worker view with a byte offset", async () => {
        const png = convertRgbaToPng(Buffer.from([0, 4, 8, 255, 67, 55, 10, 255]), 2, 1);
        const bytes = new Uint8Array(png.length + 20);

        bytes.set(png, 10);

        const screenshot = await decodeScreenshot(bytes.subarray(10, 10 + png.length));

        assert.deepEqual(screenshot, { width: 2, height: 1, data: Buffer.from([0, 4, 8, 255, 67, 55, 10, 255]) });
    });

    it("rejects transparent pixels", async () => {
        const png = convertRgbaToPng(Buffer.from([0, 0, 0, 254]), 1, 1);

        await assert.isRejected(decodeScreenshot(png), /opaque/);
    });

    it("rejects a damaged checksum even when the image can be decoded", async () => {
        const png = convertRgbaToPng(Buffer.alloc(4, 255), 1, 1);

        png[32] = (png[32] + 1) % 256;

        await assert.isRejected(decodeScreenshot(png));
    });
});
