/**
 * Wake input resolution: the `--wake-at` / `--wake-cron` text of `board wake` becomes one instant and an optional
 * cron, or a BoardError with the message the user sees. Pure; `now` is injected so the caller and tests share one clock.
 */
import { InboxError } from "../inbox/cli/ledger.ts";
import { type Job, nextFire, parseStamp } from "../inbox/cli/jobs.ts";
import { BoardError } from "../state/board.ts";

export interface ResolvedWake {
	wakeAt: string;
	wakeCron: string | null;
}

const UNIT_MS: Record<string, number> = { m: 60_000, h: 3_600_000, d: 86_400_000 };

export function resolveWake(input: { at?: string; cron?: string }, now: Date): ResolvedWake {
	if (input.at !== undefined && input.cron !== undefined) throw new BoardError("give only one of --wake-at and --wake-cron");
	if (input.cron !== undefined) {
		const cron = input.cron.trim();
		return { wakeAt: nextCronSlot(cron, now).toISOString(), wakeCron: cron };
	}
	if (input.at === undefined) throw new BoardError("give --wake-at or --wake-cron");
	const text = input.at.trim();
	const when = parseAt(text, now);
	if (when.getTime() <= now.getTime()) throw new BoardError(`${text} is in the past`);
	return { wakeAt: when.toISOString(), wakeCron: null };
}

/** The first minute strictly after `after` that matches `cron`; an invalid cron is a BoardError. */
export function nextCronSlot(cron: string, after: Date): Date {
	try {
		return nextFire({ cron } as Job, after);
	} catch (e) {
		if (e instanceof InboxError) throw new BoardError(e.message);
		throw e;
	}
}

/** `YYYY-MM-DD HH:MM` in local time. */
export function localStamp(iso: string): string {
	const d = new Date(iso);
	const p = (n: number) => String(n).padStart(2, "0");
	return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function parseAt(text: string, now: Date): Date {
	const relative = /^\+(\d+)([mhd])$/.exec(text);
	if (relative && Number(relative[1]) >= 1) return new Date(now.getTime() + Number(relative[1]) * UNIT_MS[relative[2]]);

	const clock = /^(\d{1,2}):(\d{2})$/.exec(text);
	if (clock && Number(clock[1]) <= 23 && Number(clock[2]) <= 59) {
		const [h, min] = [Number(clock[1]), Number(clock[2])];
		const today = new Date(now.getFullYear(), now.getMonth(), now.getDate(), h, min);
		if (today.getTime() > now.getTime()) return today;
		return new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, h, min);
	}

	const localDateTime = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?$/.exec(text);
	if (localDateTime) {
		const when = parseStamp(text.replace("T", " "));
		const fields = localDateTime.slice(1).map(Number);
		const [year, month, day, hour, minute, second] = fields;
		if (
			when.getFullYear() !== year ||
			when.getMonth() + 1 !== month ||
			when.getDate() !== day ||
			when.getHours() !== hour ||
			when.getMinutes() !== minute ||
			(localDateTime[6] !== undefined && when.getSeconds() !== second)
		) {
			throw new BoardError(`can't read '${text}': try +30m, +2h, +1d, 21:30 or 2026-12-16 09:00`);
		}
		return when;
	}

	const zonedDateTime = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/.exec(text);
	if (zonedDateTime) {
		const [year, month, day, hour, minute] = zonedDateTime.slice(1, 6).map(Number);
		const second = Number(zonedDateTime[6] ?? 0);
		const calendarDate = new Date(Date.UTC(year, month - 1, day));
		if (
			calendarDate.getUTCFullYear() === year &&
			calendarDate.getUTCMonth() + 1 === month &&
			calendarDate.getUTCDate() === day &&
			hour <= 23 &&
			minute <= 59 &&
			second <= 59
		) {
			const iso = new Date(text);
			if (Number.isFinite(iso.getTime())) return iso;
		}
	}

	throw new BoardError(`can't read '${text}': try +30m, +2h, +1d, 21:30 or 2026-12-16 09:00`);
}
