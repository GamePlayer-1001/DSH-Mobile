/**
 * Live Activity pushes from the plugin (T-36, plan §5.2).
 *
 *   phone starts a Live Activity while the app is open → iOS gives it a push token →
 *   the app sends `POST /m/api/live-activity/token` → this module keeps it → on every change of the
 *   agent's state it decides whether to push, with which priority → the Worker's
 *   `POST /api/push/live-activity` (relay/cloudflare/src/apns.js) forwards it to APNs.
 *
 * Inert until both ends are configured: without `config.liveActivityPush.endpoint` nothing is sent
 * (the sender answers `skipped`), and the Worker answers 503 until the owner adds the APNs key.
 *
 * Budget (§5.2 "mix priority 5 and 10 so the hourly budget lasts"; Apple publishes no numbers):
 *   - priority 10 only when something new needs the user (needs-you count rose) and for the end,
 *     at most P10_PER_HOUR per activity; beyond that the same push goes out at priority 5;
 *   - everything else at priority 5, coalesced to one push per MIN_GAP_MS (the latest state wins);
 *   - at most ALL_PER_HOUR pushes per activity per rolling hour;
 *   - while a task runs with nothing new, one refresh every KEEPALIVE_MS so the Lock Screen does not
 *     mark it stale;
 *   - nothing after MAX_ACTIVITY_MS (iOS ends an activity after 8 h; 12 h on the Lock Screen).
 * Over an 8-hour run that is at most 8 × (P10_PER_HOUR + ALL_PER_HOUR) pushes, under the Worker's
 * own per-token ceiling. Every payload stays under 4 KB (MAX_PAYLOAD_BYTES).
 *
 * The token, the content (conversation titles) and the labels are user data: never logged.
 *
 * Wiring: lib/index.js creates it next to the phone actions, feeds `update()` on every agent status change and
 * every 5 s while a token is registered (approvals and questions), and closes it on shutdown; the route is in
 * lib/routes/app-state.js. Config: `liveActivityPush.endpoint` (lib/config.js).
 */
import { readBody, sendError, sendJson } from "./http-util.js";

export const MIN_GAP_MS = 60_000;
export const KEEPALIVE_MS = 25 * 60_000;
export const STALE_AFTER_MS = 30 * 60_000;
export const END_DISMISS_AFTER_MS = 15 * 60_000;
export const P10_PER_HOUR = 12;
export const ALL_PER_HOUR = 60;
export const MAX_ACTIVITY_MS = 8 * 3600_000;
export const MAX_PAYLOAD_BYTES = 4096;
export const MAX_REGISTRATIONS = 4;
const HOUR = 3600_000;

const TOKEN_RE = /^[0-9a-f]{64,200}$/;
const ID_RE = /^[A-Za-z0-9-]{1,64}$/;
const STATES = ["idle", "thinking", "working", "needsYou", "error", "offline"];
const FRAMES = { idle: "idle", thinking: "thinking", working: "focus", needsYou: "worried", error: "error", offline: "sleepy" };
const DEFAULT_LABELS = {
	idle: "Idle",
	thinking: "Thinking",
	working: "Working",
	needsYou: "Needs you",
	error: "Something failed",
	offline: "Not connected",
	needsYouCount: "{0} waiting for you",
};
// eslint-disable-next-line no-control-regex
const clean = (v, max) => (typeof v === "string" ? v.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, max) : "");

/** The phone's labels (its own language), checked; unknown keys dropped, missing ones in English. */
export function checkLabels(raw) {
	const out = { ...DEFAULT_LABELS };
	if (raw && typeof raw === "object") {
		for (const k of Object.keys(DEFAULT_LABELS)) {
			const v = clean(raw[k], 60);
			if (v) out[k] = v;
		}
	}
	return out;
}

/**
 * What the Live Activity shows, from the plugin's summary of the agent:
 * `{ running, needsYou, failed?, thinking?, task?, session?, connected? }`.
 * Field names are the app's `DSHActivityAttributes.ContentState` (ios/Shared/DSHWidgetShared.swift).
 */
export function contentState(summary, labels = DEFAULT_LABELS) {
	const running = Math.max(0, Math.trunc(Number(summary?.running) || 0));
	const needsYou = Math.max(0, Math.trunc(Number(summary?.needsYou) || 0));
	const state =
		summary?.connected === false ? "offline"
		: needsYou > 0 ? "needsYou"
		: summary?.failed ? "error"
		: running > 0 ? (summary?.thinking ? "thinking" : "working")
		: "idle";
	const cs = { state, label: labels[state], frame: FRAMES[state], running, needsYou };
	const task = clean(summary?.task, 80);
	if (task) cs.task = task;
	const session = clean(summary?.session, 120);
	if (session) cs.session = session;
	if (needsYou > 0) cs.needsYouText = labels.needsYouCount.replace("{0}", String(needsYou));
	return cs;
}

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
export const isActive = (cs) => cs.running > 0 || cs.needsYou > 0;

/**
 * Pure: should [reg] get a push for [next] at [now]? Returns
 *   { send: true, priority, event, alert } | { send: false, retryAt?, expired? }.
 * `reg`: { startedAt, last, lastSentAt, sent: [{at, priority}] }.
 */
export function decidePush(reg, next, now, { ending = false } = {}) {
	if (now - reg.startedAt >= MAX_ACTIVITY_MS) return { send: false, expired: true };
	const recent = reg.sent.filter((s) => now - s.at < HOUR);
	const p10 = recent.filter((s) => s.priority === 10).length;
	const roomAt = recent.length >= ALL_PER_HOUR ? recent[recent.length - ALL_PER_HOUR].at + HOUR : null;
	const event = ending ? "end" : "update";
	const changed = !same(next, reg.last);
	if (!changed && !ending) {
		const due = isActive(next) && reg.lastSentAt !== null && now - reg.lastSentAt >= KEEPALIVE_MS;
		if (!due) return { send: false };
		if (roomAt !== null) return { send: false, retryAt: roomAt };
		return { send: true, priority: 5, event };
	}
	if (roomAt !== null) return { send: false, retryAt: roomAt };
	const rose = next.needsYou > (reg.last?.needsYou ?? 0);
	if ((rose || ending) && p10 < P10_PER_HOUR) {
		return { send: true, priority: 10, event, alert: rose && !ending };
	}
	if (reg.lastSentAt !== null && now - reg.lastSentAt < MIN_GAP_MS) {
		return { send: false, retryAt: reg.lastSentAt + MIN_GAP_MS };
	}
	return { send: true, priority: 5, event };
}

/** The APNs payload. Shrinks the task (then drops it) until it fits in MAX_PAYLOAD_BYTES. */
export function buildPayload(cs, { now, event = "update", alert = false, pcName = "" }) {
	const nowSec = Math.floor(now / 1000);
	const state = { ...cs };
	const make = () => {
		const aps = { timestamp: nowSec, event, "content-state": state, "stale-date": nowSec + STALE_AFTER_MS / 1000 };
		if (event === "end") aps["dismissal-date"] = nowSec + END_DISMISS_AFTER_MS / 1000;
		if (alert && cs.needsYouText) aps.alert = { title: clean(pcName, 60) || cs.label, body: cs.needsYouText };
		return { aps };
	};
	let payload = make();
	while (Buffer.byteLength(JSON.stringify(payload)) > MAX_PAYLOAD_BYTES && state.task) {
		state.task = state.task.length > 8 ? state.task.slice(0, Math.floor(state.task.length / 2)) : undefined;
		if (!state.task) delete state.task;
		payload = make();
	}
	return payload;
}

/**
 * Sends one push through the Worker. Without an endpoint: `{ skipped: "not-configured" }`, nothing
 * leaves the computer. Returns `{ ok, gone }` (`gone`: the activity is over, drop the token).
 */
export function createWorkerSender({ endpoint, fetchImpl = globalThis.fetch, timeoutMs = 10_000 } = {}) {
	const base = typeof endpoint === "string" && /^https:\/\/[^/\s]+/.test(endpoint) ? endpoint.replace(/\/+$/, "") : null;
	return async ({ token, environment, priority, payload }) => {
		if (!base) return { skipped: "not-configured" };
		const res = await fetchImpl(`${base}/api/push/live-activity`, {
			method: "POST",
			headers: { "content-type": "application/json", "user-agent": "dsh-mobile-remote" },
			body: JSON.stringify({ token, environment, priority, payload }),
			signal: AbortSignal.timeout(timeoutMs),
		});
		return { ok: res.status === 200, gone: res.status === 410, status: res.status };
	};
}

/**
 * @param {object} o
 * @param {(push: object) => Promise<object>} o.send   usually createWorkerSender(...)
 * @param {() => number} [o.now]
 * @param {{ debug?: Function, info?: Function }} [o.logger]
 */
export function createLiveActivity({ send, now = Date.now, logger = {}, setTimer = setTimeout, clearTimer = clearTimeout, keepAliveEvery = 5 * 60_000 } = {}) {
	/** activityId → registration */
	const regs = new Map();
	let ticker = null;
	const startTicker = () => {
		if (ticker || !keepAliveEvery) return;
		ticker = setInterval(() => {
			if (regs.size === 0) {
				clearInterval(ticker);
				ticker = null;
				return;
			}
			for (const [id, reg] of regs) if (!reg.timer) void push(id, reg);
		}, keepAliveEvery);
		ticker.unref?.();
	};
	let current = contentState({ running: 0, needsYou: 0 });
	let lastSummary = { running: 0, needsYou: 0 };

	const log = (msg) => logger.debug?.(`[live-activity] ${msg}`);

	async function push(id, reg, ending = false) {
		if (reg.timer) {
			clearTimer(reg.timer);
			reg.timer = null;
		}
		const t = now();
		const next = contentState(lastSummary, reg.labels);
		const d = decidePush(reg, next, t, { ending });
		if (d.expired) {
			regs.delete(id);
			log(`expired ${id}`);
			return;
		}
		if (!d.send) {
			if (d.retryAt) reg.timer = setTimer(() => void push(id, reg, ending), Math.max(0, d.retryAt - t));
			return;
		}
		reg.last = next;
		reg.lastSentAt = t;
		reg.sent = [...reg.sent.filter((s) => t - s.at < HOUR), { at: t, priority: d.priority }];
		const payload = buildPayload(next, { now: t, event: d.event, alert: d.alert, pcName: reg.pcName });
		try {
			const out = await send({ token: reg.token, environment: reg.environment, priority: d.priority, payload });
			if (out?.gone || d.event === "end") regs.delete(id);
			log(`${id} ${d.event} p${d.priority}${out?.skipped ? ` (${out.skipped})` : ""}`);
		} catch (e) {
			log(`${id} send failed: ${e?.name ?? "error"}`);
		}
	}

	return {
		/** The agent's summary changed: `{ running, needsYou, failed?, thinking?, task?, session? }`. */
		update(summary) {
			lastSummary = summary ?? { running: 0, needsYou: 0 };
			current = contentState(lastSummary);
			for (const [id, reg] of regs) {
				const next = contentState(lastSummary, reg.labels);
				// Quiet now and it was active: end the activity (priority 10, dismissed after 15 min).
				const ending = !isActive(next) && reg.last !== null && isActive(reg.last);
				void push(id, reg, ending);
			}
		},

		/** `POST /live-activity/token` (register, or `{activityId, token: null}` to forget). */
		async handle(req, res, method) {
			if (method !== "POST") return sendError(res, 405, "method-not-allowed"), true;
			let body;
			try {
				body = JSON.parse(await readBody(req, 8 * 1024));
			} catch {
				return sendError(res, 400, "invalid-json"), true;
			}
			const id = body?.activityId;
			if (typeof id !== "string" || !ID_RE.test(id)) return sendError(res, 400, "invalid-activity-id"), true;
			if (body.token === null) {
				const reg = regs.get(id);
				if (reg?.timer) clearTimer(reg.timer);
				regs.delete(id);
				return sendJson(res, 200, { ok: true }), true;
			}
			if (typeof body.token !== "string" || !TOKEN_RE.test(body.token)) return sendError(res, 400, "invalid-token"), true;
			const environment = body.environment === "sandbox" ? "sandbox" : "production";
			const startedAt = Number.isFinite(body.startedAt) && body.startedAt <= now() ? body.startedAt : now();
			if (!regs.has(id) && regs.size >= MAX_REGISTRATIONS) {
				// The oldest goes: iOS lets an app run only a few activities at once anyway.
				const [oldest] = regs.keys();
				const old = regs.get(oldest);
				if (old?.timer) clearTimer(old.timer);
				regs.delete(oldest);
			}
			const prev = regs.get(id);
			regs.set(id, {
				token: body.token,
				environment,
				labels: checkLabels(body.labels),
				pcName: clean(body.pcName, 60),
				startedAt,
				// The app started the activity with what it knew: count that as the last state shown.
				last: prev?.last ?? (body.contentState && typeof body.contentState === "object" ? contentState(body.contentState, checkLabels(body.labels)) : null),
				lastSentAt: prev?.lastSentAt ?? null,
				sent: prev?.sent ?? [],
				timer: prev?.timer ?? null,
			});
			startTicker();
			log(`registered ${id}`);
			return sendJson(res, 200, { ok: true, budget: { p10PerHour: P10_PER_HOUR, perHour: ALL_PER_HOUR, minGapMs: MIN_GAP_MS } }), true;
		},

		/** For tests and diagnostics. */
		get size() {
			return regs.size;
		},
		get current() {
			return current;
		},

		/** What the keepalive timer does; exported for tests. */
		tick() {
			for (const [id, reg] of regs) if (!reg.timer) void push(id, reg);
		},

		close() {
			if (ticker) clearInterval(ticker);
			ticker = null;
			for (const reg of regs.values()) if (reg.timer) clearTimer(reg.timer);
			regs.clear();
		},
	};
}

export { STATES as LIVE_ACTIVITY_STATES };

/**
 * The plugin's side in one call (lib/index.js): the service, the agent summary it pushes, and the 5 s look
 * (approvals and questions come and go without an agent status change) while a token is registered.
 * `refresh()` on every agent status change; `close()` on shutdown.
 *
 * @param {object} o
 * @param {object} o.ctx            the plugin context (`ctx.get("agents")`, `ctx.logger`)
 * @param {object} o.config         the plugin config (`liveActivityPush.endpoint`)
 * @param {(agent: object) => string} o.agentSessionId
 * @param {(session: object) => string} o.sessionTitleOf
 * @param {() => Array<{rpcId?: unknown}>} o.pending  pending approvals and questions (one entry per phone)
 */
export function attachLiveActivity({ ctx, config, agentSessionId, sessionTitleOf, pending, send, every = 5_000 }) {
	const service = createLiveActivity({ send: send ?? createWorkerSender({ endpoint: config?.liveActivityPush?.endpoint }), logger: ctx?.logger ?? {} });
	const summary = () => {
		let running = 0, task, session;
		for (const a of ctx.get("agents")?.list?.() ?? []) {
			if (!(a?.status === "running" || a?.status === "busy") || a?.session?.header?.origin === "subagent") continue;
			running++;
			if (!session) {
				session = agentSessionId(a);
				task = sessionTitleOf(a.session);
			}
		}
		// The same approval or question goes to every connected phone: count it once.
		const needsYou = new Set(pending().map((e) => e?.rpcId)).size;
		return { running, needsYou, task, session };
	};
	const refresh = () => {
		if (service.size === 0) return;
		try {
			service.update(summary());
		} catch {
			// A summary that can't be read this time is retried on the next look.
		}
	};
	const timer = every ? setInterval(refresh, every) : null;
	timer?.unref?.();
	return {
		handle: (req, res, method) => service.handle(req, res, method),
		refresh,
		summary,
		get size() {
			return service.size;
		},
		close() {
			if (timer) clearInterval(timer);
			service.close();
		},
	};
}
