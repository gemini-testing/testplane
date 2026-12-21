export function updatePeak(features: Float32Array | Float64Array, column: number, value: number): void {
    features[column] = Math.max(features[column], value);
}
