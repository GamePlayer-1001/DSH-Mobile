/**
 * Break reminder (T-15; plan §5.7, decision D10). Work framing only: it says how long you
 * have been working and nothing else. No streaks, no guilt, nothing caused by absence.
 *
 * What counts as activity is decided by the caller and fed in through `activity()`: in the
 * plugin that is activity *from a person* (a message the user typed in any DSH client, see
 * `isUserActivityEvent`, and a write request from the phone), not the agent's own output or
 * injected messages, so an unattended run does not count.
 *
 * Rules:
 *  - a gap of `idleResetMs` (10 min) or more between activities starts the count again;
 *  - after `afterMs` (2 h) of continuous activity, `check()` reminds once and the count
 *    starts again, so the next reminder needs another full stretch;
 *  - at most one reminder per `minIntervalMs` (2 h), whatever happens to the count;
 *  - never while `isQuiet(date)` says quiet hours; never while `isEnabled()` is false.
 *
 * Pure state plus an injected clock, so every rule can be tested with a fake one. Nothing is
 * written to disk: after a restart the count starts again, which can only delay a reminder.
 */

/**
 * Whether a session event is a person typing (T-15 review follow-up). Only `user/message`
 * events whose source is `"user"` count (the kernel marks system injections with `plugin`,
 * `tool`, `model`, `agent-instructions` and so on, in `data.source` or `data.message.source`),
 * and never in a subagent session. Otherwise an unattended tool loop that injects messages
 * would keep the count going and the user would be told they worked 2 h while away.
 */
export function isUserActivityEvent(session, event) {
	if (event?.type !== "user/message") return false;
	if (session?.header?.origin === "subagent") return false;
	const kind = event?.data?.source?.kind ?? event?.data?.message?.source?.kind;
	return kind === "user";
}

export const BREAK_AFTER_MS = 2 * 60 * 60_000;
export const BREAK_IDLE_RESET_MS = 10 * 60_000;
export const BREAK_MIN_INTERVAL_MS = 2 * 60 * 60_000;
/** How often the plugin calls `check()`. Minute precision is plenty for a 2-hour rule. */
export const BREAK_CHECK_MS = 60_000;

/**
 * @param {object} [e]
 * @param {() => number} [e.now] clock in ms (tests inject a fake one)
 * @param {() => boolean} [e.isEnabled] the off switches (config and the app's setting)
 * @param {(at: Date) => boolean} [e.isQuiet] quiet hours, in local time
 * @param {(r: {at: number, workedMs: number}) => void} [e.remind] deliver one reminder
 * @param {number} [e.afterMs]
 * @param {number} [e.idleResetMs]
 * @param {number} [e.minIntervalMs]
 */
export function createBreakReminder({
	now = () => Date.now(),
	isEnabled = () => true,
	isQuiet = () => false,
	remind = () => {},
	afterMs = BREAK_AFTER_MS,
	idleResetMs = BREAK_IDLE_RESET_MS,
	minIntervalMs = BREAK_MIN_INTERVAL_MS,
} = {}) {
	/** Start of the current continuous stretch, or null when there is none. */
	let streakStart = null;
	let lastActivityAt = null;
	let lastRemindedAt = null;
	let lastReason = "no-activity";
	let timer = null;

	const reset = () => {
		streakStart = null;
		lastActivityAt = null;
	};

	/** Record one piece of client activity. */
	function activity(at = now()) {
		// A long gap, or the clock moving backwards, starts a new stretch.
		if (lastActivityAt === null || at < lastActivityAt || at - lastActivityAt >= idleResetMs) streakStart = at;
		lastActivityAt = at;
	}

	/** Decide whether to remind now. Returns `{ fired, reason, workedMs? }`. */
	function check(at = now()) {
		const result = (() => {
			if (streakStart === null) return { fired: false, reason: "no-activity" };
			if (at < lastActivityAt) {
				reset();
				return { fired: false, reason: "clock-moved-back" };
			}
			if (at - lastActivityAt >= idleResetMs) {
				reset();
				return { fired: false, reason: "idle-reset" };
			}
			// Switched off: keep counting, so switching it back on behaves as if it had been on.
			if (!isEnabled()) return { fired: false, reason: "disabled" };
			const workedMs = at - streakStart;
			if (workedMs < afterMs) return { fired: false, reason: "not-yet" };
			if (lastRemindedAt !== null && at >= lastRemindedAt && at - lastRemindedAt < minIntervalMs) {
				return { fired: false, reason: "min-interval" };
			}
			if (isQuiet(new Date(at))) return { fired: false, reason: "quiet-hours" };
			lastRemindedAt = at;
			streakStart = at;
			remind({ at, workedMs });
			return { fired: true, reason: "sent", workedMs };
		})();
		lastReason = result.reason;
		return result;
	}

	function start(intervalMs = BREAK_CHECK_MS) {
		if (timer) return;
		timer = setInterval(() => {
			try {
				check();
			} catch {
				// A failing delivery must not stop the timer; the next check tries again later.
			}
		}, intervalMs);
		timer.unref?.();
	}

	function stop() {
		if (timer) clearInterval(timer);
		timer = null;
	}

	return {
		activity,
		check,
		start,
		stop,
		/** Read-only state for diagnostics and tests. */
		snapshot: () => ({ streakStart, lastActivityAt, lastRemindedAt, lastReason, running: timer !== null }),
	};
}
