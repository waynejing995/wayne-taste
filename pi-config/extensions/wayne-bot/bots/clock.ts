/**
 * Clock-gap detection between heartbeat ticks: wall-clock jumps backwards, suspend/sleep
 * (wall and monotonic clocks diverge), or long main-thread stalls.
 */
export const GAP_MS = 45_000;
const SUSPEND_DIFF_MS = 20_000;
/** Quiet period after the last change in a bot's inbox dir before the home delivers. */
export const DIR_DEBOUNCE_MS = 1_000;

export interface ClockReading {
	wall: number;
	mono: number;
}

export type ClockGap = {
	kind: "stall" | "suspend" | "wall-back";
	seconds: number;
};

/**
 * Classify elapsed `{ wall, mono }` millisecond deltas in priority order:
 * `wall-back` (dWall < 0) -> `suspend` (|dWall - dMono| > 20s) -> `stall` (dWall > 45s or dMono > 45s).
 */
export function classifyGap(prev: ClockReading, now: ClockReading): ClockGap | undefined {
	const dWall = now.wall - prev.wall;
	const dMono = now.mono - prev.mono;
	if (dWall < 0) return { kind: "wall-back", seconds: Math.round(-dWall / 1000) };
	if (Math.abs(dWall - dMono) > SUSPEND_DIFF_MS) return { kind: "suspend", seconds: Math.round(dWall / 1000) };
	if (dWall > GAP_MS || dMono > GAP_MS) return { kind: "stall", seconds: Math.round(Math.max(dWall, dMono) / 1000) };
	return undefined;
}
