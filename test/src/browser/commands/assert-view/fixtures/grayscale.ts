import { convertRgbaToPng } from "src/utils/eight-bit-rgba-to-png";

export function grayscale(width: number, height: number, shade: (x: number, y: number) => number): Buffer {
    const pixels = Buffer.alloc(width * height * 4, 255);

    for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
            const offset = 4 * (width * y + x);

            pixels.fill(shade(x, y), offset, offset + 3);
        }
    }

    return convertRgbaToPng(pixels, width, height);
}
