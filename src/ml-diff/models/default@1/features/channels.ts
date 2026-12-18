// Approximate Rec. 709 luma with the integer weights used during training.
// The signed channel differences can cancel even on a large change in color.
export function lumaDelta(red: number, green: number, blue: number): number {
    return Math.abs(54 * red + 183 * green + 19 * blue) / 256;
}

// The peak is the largest absolute RGB delta. The region and shift models
// were trained with a different tie-breaker from the other extractors.
export function dominantChannel(
    redDelta: number,
    greenDelta: number,
    peak: number,
    prefer: "green" | "red" = "green",
): number {
    const red = Math.abs(redDelta) === peak;
    const green = Math.abs(greenDelta) === peak;

    if (green && (!red || prefer === "green")) {
        return 1;
    }

    return red ? 0 : 2;
}

// Measure how far each center pixel falls outside the other image's
// neighborhood range, keeping the larger of the two distances.
export function channelNovelty(
    ref: number,
    actual: number,
    refMin: number,
    refMax: number,
    actMin: number,
    actMax: number,
): number {
    return Math.max(0, ref - actMax, actMin - ref, actual - refMax, refMin - actual);
}
