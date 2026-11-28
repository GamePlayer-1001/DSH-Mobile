/**
 * What a proactive message may say (T-32; plan §5.7, decisions D1, D4, D7).
 *
 * Real things only, in this order:
 *   1. a reminder coming due (one the user set; `lib/reminders.js`);
 *   2. an approval or question that has been waiting for a while;
 *   3. task news when the user returns to the phone: tasks that finished while nobody was using DSH;
 *   4. a morning summary, once a day, in the hours after quiet hours end.
 * Each is skipped when it has nothing real in it. Nothing here is triggered by the user being
 * away: no "thinking of you", no "it's been a while", no streaks. When the scheduler is in
 * "less" mode (3 days without a reaction) only 1 and 2 are left.
 *
 * Pure functions: every input is passed in, so each rule has a fake-clock test.
 */

export const DUE_LEAD_MS = 15 * 60_000;
export const DUE_STALE_MS = 24 * 60 * 60_000;
export const STALE_PENDING_MS = 10 * 60_000;
export const RETURN_WINDOW_MS = 10 * 60_000;
export const MORNING_WINDOW_MS = 3 * 60 * 60_000;
export const DEFAULT_IDLE_MS = 30 * 60_000;
/** "Chatting right now": a message typed in a DSH client within this window. */
export const CHATTING_MS = 5 * 60_000;

const hm = (ms) => {
	const d = new Date(ms);
	return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
};
const clip = (text, n = 80) => {
	const t = String(text ?? "").replace(/\s+/g, " ").trim();
	return t.length <= n ? t : `${t.slice(0, n - 1)}…`;
};

/**
 * "The user is idle" for the proactive gate: no typed message or phone action for `idleMs`.
 * One exception: right after the user returns to the phone (the app reconnects after being
 * idle), the app's own background writes must not count as chatting, or the task news meant for
 * that moment could never go out. Inside the return window only a typed message counts.
 */
export function isUserIdle({ now, lastActivityAt = 0, lastTypedAt = 0, returnedAt = null, idleMs = DEFAULT_IDLE_MS }) {
	const t = now.getTime();
	if (returnedAt != null && t - returnedAt >= 0 && t - returnedAt < RETURN_WINDOW_MS) return lastTypedAt < returnedAt;
	return t - lastActivityAt >= idleMs;
}

/** Reminders that are due within the lead time, or overdue by less than a day, and not done. */
export function dueReminders(reminders, now) {
	const t = now.getTime();
	return (reminders ?? [])
		.filter((r) => r && !r.doneAt && Number.isFinite(r.dueAt) && r.dueAt - t <= DUE_LEAD_MS && t - r.dueAt <= DUE_STALE_MS)
		.sort((a, b) => a.dueAt - b.dueAt);
}

/** The morning window: from the end of quiet hours (local time) for MORNING_WINDOW_MS. */
export function inMorningWindow(now, quietEnd = "08:30") {
	const m = /^(\d{1,2}):(\d{2})$/.exec(String(quietEnd ?? "").trim());
	const [h, min] = m ? [Number(m[1]), Number(m[2])] : [8, 30];
	const start = new Date(now.getFullYear(), now.getMonth(), now.getDate(), h, min).getTime();
	const t = now.getTime();
	return t >= start && t < start + MORNING_WINDOW_MS;
}

const dayKey = (now) =>
	`${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;

/**
 * Pick the one thing worth saying now, or null.
 *
 * @param {object} e
 * @param {Date} e.now
 * @param {"normal"|"less"} [e.level] silence level from the scheduler
 * @param {string[]} [e.sentKeys] keys already sent: skipped, so the next item gets its turn
 * @param {Array<{id: string, text: string, dueAt: number, doneAt?: number, sessionId?: string}>} [e.reminders]
 * @param {Array<{key: string, id: string, sessionId: string, approval: boolean, toolName?: string, at: number}>} [e.pending]
 * @param {Array<{kind: "completed"|"failed", time: number, sessionId: string}>} [e.finished] task results
 * @param {{at: number, since: number}|null} [e.returned] when the user came back to the app, and
 *        the point from which finished tasks are news (see lib/index.js, POST /presence)
 * @param {string} [e.quietEnd] end of quiet hours, "HH:MM"
 * @param {boolean} [e.dueOnly] only due reminders (the scheduler's lighter gate for them)
 * @param {Set<string>|string[]} [e.busySessions] sessions with a running agent: their reminders wait
 * @returns {{key: string, kind: string, title: string, text: string, sessionId: string, until?: number}|null}
 */
export function pickMaterial({ now, level = "normal", sentKeys = [], reminders = [], pending = [], finished = [], returned = null, quietEnd = "08:30", dueOnly = false, busySessions = [] }) {
	const sent = new Set(sentKeys);
	const busy = new Set(busySessions);
	const t = now.getTime();
	const candidates = [];

	for (const r of dueReminders(reminders, now)) {
		// A reminder tied to a session waits while that session's agent is running.
		if (r.sessionId && busy.has(r.sessionId)) continue;
		const overdue = r.dueAt < t;
		candidates.push({
			key: `due:${r.id}:${r.dueAt}`,
			kind: "due",
			title: "提醒到期",
			text: overdue ? `提醒：${clip(r.text)}（${hm(r.dueAt)} 已到）` : `提醒：${clip(r.text)}（${hm(r.dueAt)} 到期）`,
			sessionId: r.sessionId ?? "",
		});
	}

	if (dueOnly) return candidates.find((c) => !sent.has(c.key)) ?? null;

	for (const p of pending ?? []) {
		if (!p || !Number.isFinite(p.at) || t - p.at < STALE_PENDING_MS || !p.sessionId || !p.id) continue;
		candidates.push({
			key: `pending:${p.key}:${p.id}`,
			kind: "pending",
			title: "有事在等你",
			text: p.approval
				? `有个工具调用（${String(p.toolName ?? "").trim() || "未命名"}）还等着你点头。`
				: "有个问题还等着你回一句。",
			sessionId: p.sessionId,
		});
	}

	if (level === "normal" && returned && t - returned.at >= 0 && t - returned.at < RETURN_WINDOW_MS) {
		const news = (finished ?? []).filter((f) => f && f.time > (returned.since ?? 0) && f.time <= returned.at);
		if (news.length > 0) {
			const done = news.filter((f) => f.kind === "completed").length;
			const failed = news.filter((f) => f.kind === "failed").length;
			const parts = [done > 0 ? `${done} 个完成` : "", failed > 0 ? `${failed} 个失败` : ""].filter(Boolean);
			const sessions = [...new Set(news.map((f) => f.sessionId))];
			candidates.push({
				key: `news:${returned.at}`,
				kind: "news",
				title: "任务有了结果",
				text: `有 ${news.length} 个任务有了结果：${parts.join("，")}。`,
				sessionId: sessions.length === 1 ? sessions[0] : "",
				// Once said, results up to here are not news again (the caller moves `since`).
				until: returned.at,
			});
		}
	}

	if (level === "normal" && inMorningWindow(now, quietEnd)) {
		const dayAgo = t - 24 * 60 * 60_000;
		const recent = (finished ?? []).filter((f) => f && f.time > dayAgo && f.time <= t);
		const done = recent.filter((f) => f.kind === "completed").length;
		const failed = recent.filter((f) => f.kind === "failed").length;
		const endOfDay = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1).getTime();
		const dueToday = (reminders ?? []).filter((r) => r && !r.doneAt && Number.isFinite(r.dueAt) && r.dueAt >= t && r.dueAt < endOfDay).length;
		const waiting = (pending ?? []).filter((p) => p && p.sessionId && p.id).length;
		const parts = [
			done > 0 ? `过去一天完成 ${done} 个任务` : "",
			failed > 0 ? `${failed} 个失败` : "",
			dueToday > 0 ? `今天有 ${dueToday} 个提醒` : "",
			waiting > 0 ? `${waiting} 个审批或问题在等你` : "",
		].filter(Boolean);
		if (parts.length > 0) {
			candidates.push({
				key: `morning:${dayKey(now)}`,
				kind: "morning",
				title: "今日概览",
				text: `今日概览：${parts.join("；")}。`,
				sessionId: "",
			});
		}
	}

	return candidates.find((c) => !sent.has(c.key)) ?? null;
}
