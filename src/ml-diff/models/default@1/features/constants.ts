// A pixel is active when at least one 8-bit channel changes by this much.
export const MIN_CHANNEL_DELTA = 3;

// The ink, window and component summaries use the same score bins and
// finite placeholder for missing candidates. Patches use a different floor.
export const MISSING_SCORE = -40;
export const STRONG_SCORE = 3;
