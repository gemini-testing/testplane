// Use the same minimum change when building the shape mask and marking tiles for the report.
export const MIN_CHANGE_DELTA = 12;

export interface Bounds {
    left: number;
    right: number;
    top: number;
    bottom: number;
}

// Guard color thresholds use the largest absolute RGB channel difference (0–255).
export function distance(a: Buffer, i: number, b: Buffer, j: number): number {
    return Math.max(Math.abs(a[i] - b[j]), Math.abs(a[i + 1] - b[j + 1]), Math.abs(a[i + 2] - b[j + 2]));
}
