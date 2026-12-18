import type { CoordBounds } from "looks-same";

/** Opaque, row-major RGBA pixels in the format returned by Testplane's PNG decoder. */
export interface Screenshot {
    width: number;
    height: number;
    data: Buffer;
}

export interface ComparisonResult {
    equal: boolean;
    reason?: string;
    score?: number | null;
    diffRects?: CoordBounds[];
}

export type Compare = (reference: Buffer, actual: Buffer) => Promise<ComparisonResult>;

export interface WorkerRequest {
    id: number;
    reference: Uint8Array;
    actual: Uint8Array;
}

export type WorkerResponse = { id: number; result: ComparisonResult } | { id: number; error: string };
