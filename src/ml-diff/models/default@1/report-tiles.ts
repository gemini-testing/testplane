import { RGBA_CHANNELS as PIXEL_BYTES } from "../../../constants/png";
import { distance, MIN_CHANGE_DELTA } from "./guards/pixels";

import type { CoordBounds } from "looks-same";
import type { Screenshot } from "../../types";
import type { Bounds } from "./guards/pixels";

const TILE_SIZE = 32;

interface ReportTiles {
    mark(x: number, y: number): void;
    markArea(area: Bounds): void;
    toRects(): CoordBounds[];
}

function hasChanges(reference: Screenshot, actual: Screenshot, tile: CoordBounds): boolean {
    for (let y = tile.top; y <= tile.bottom; y++) {
        const start = (y * actual.width + tile.left) * PIXEL_BYTES;
        const end = (y * actual.width + tile.right + 1) * PIXEL_BYTES;

        for (let i = start; i < end; i++) {
            if (reference.data[i] !== actual.data[i]) {
                return true;
            }
        }
    }

    return false;
}

export function createReportTiles(reference: Screenshot, actual: Screenshot): ReportTiles {
    const { width, height } = actual;
    const columns = Math.ceil(width / TILE_SIZE);
    const marked = new Set<number>();

    function mark(x: number, y: number): void {
        marked.add(Math.floor(y / TILE_SIZE) * columns + Math.floor(x / TILE_SIZE));
    }

    // A detected shape can span several tiles. Only mark tiles containing a changed pixel.
    function markArea({ left, right, top, bottom }: Bounds): void {
        for (let y = top; y <= bottom; y++) {
            for (let x = left; x <= right; x++) {
                const i = (y * width + x) * PIXEL_BYTES;

                if (distance(reference.data, i, actual.data, i) >= MIN_CHANGE_DELTA) {
                    mark(x, y);
                }
            }
        }
    }

    function bounds(id: number): CoordBounds {
        const left = (id % columns) * TILE_SIZE;
        const top = Math.floor(id / columns) * TILE_SIZE;

        return {
            left,
            top,
            right: Math.min(left + TILE_SIZE, width) - 1,
            bottom: Math.min(top + TILE_SIZE, height) - 1,
        };
    }

    function toRects(): CoordBounds[] {
        if (marked.size) {
            return [...marked].sort((a, b) => a - b).map(bounds);
        }

        // A whole-image mismatch may have no local prediction. Highlight every changed tile in that case.
        const changed: CoordBounds[] = [];
        const count = columns * Math.ceil(height / TILE_SIZE);

        for (let id = 0; id < count; id++) {
            const tile = bounds(id);

            if (hasChanges(reference, actual, tile)) {
                changed.push(tile);
            }
        }

        return changed;
    }

    return { mark, markArea, toRects };
}
