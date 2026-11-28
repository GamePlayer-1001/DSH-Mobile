/**
 * Phone notifications through the Worker (T-42, plan §5.2), end-to-end encrypted.
 *
 *   phone (app open, paired) → `POST /m/api/push/register {platform, token, environment, keyId, key}` → kept here
 *   (on disk: the phone is usually NOT connected when a push is needed) → something needs the user while no
 *   phone has the app in the foreground → `notify()` seals the text with that phone's key →
 *   Worker `POST /api/push/notify {platform, token, environment, e}` (relay/cloudflare/src/push.js) →
 *   APNs (iOS Notification Service Extension decrypts) or FCM (the Android messaging service decrypts).
 *
 * The key: 32 random bytes the **phone** generates for this computer and sends over the paired channel (the
 * same channel that carries the session content; relay traffic is Noise-encrypted end to end). The Worker sees
 * the push token and the sealed box only. Sealed box = base64url(keyId 8 ‖ nonce 12 ‖ AES-256-GCM ciphertext ‖
 * tag 16), AAD "dsh-push-v1". The phone side and the test vector are in the shared protocol note
 * (docs: relay/cloudflare/OPERATIONS.md §13).
 *
 * Inert until configured: without `phonePush.endpoint` (or, as a fallback, `liveActivityPush.endpoint`) nothing
 * leaves the computer; the Worker answers 503 until the owner adds the APNs key / FCM service account.
 * Phones without Google services never register (no FCM token) and keep the PC-side channels (T-64).
 *
 * Tokens, keys and notification text are user data: never logged. Logs carry counts and outcomes only.
 */
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { readBody, sendError, sendJson } from "./http-util.js";

export const PUSH_AAD = "dsh-push-v1";
export const ANSWER_AAD = "dsh-push-answer-v1|";
export const MAX_REGISTRATIONS = 8;
/** A lock-screen answer older than this is refused (the request it answers has long ended anyway). */
export const ANSWER_MAX_AGE_MS = 10 * 60_000;
/** The notification plaintext stays under this, so the sealed box fits the Worker's 3000 characters. */
export const MAX_PLAINTEXT_BYTES = 2048;
const FILE = "push-registrations.json";

const KEY_ID_RE = /^[0-9a-f]{16}$/;
const APNS_TOKEN_RE = /^[0-9a-f]{64,200}$/;
const FCM_TOKEN_RE = /^[A-Za-z0-9_:-]{20,400}$/;
const KINDS = new Set(["needs-you", "done", "failed", "phone-action", "reminder"]);
/** pushSend's kinds (lib/index.js) → the notification's `kind`. Kinds not listed (balance, break) stay PC-side channels only. */
export const PHONE_PUSH_KINDS = Object.freeze({ "needs-answer": "needs-you", completed: "done", failed: "failed", reminder: "reminder" });

// eslint-disable-next-line no-control-regex
const clean = (v, max) => (typeof v === "string" ? v.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, " ").trim().slice(0, max) : "");
/** One line: no control characters at all (titles, the PC name). */
// eslint-disable-next-line no-control-regex
const line = (v, max) => clean(typeof v === "string" ? v.replace(/[\u0000-\u001f\u007f]/g, " ") : v, max);
const b64u = {
	enc: (buf) => Buffer.from(buf).toString("base64url"),
	dec: (s) => Buffer.from(s, "base64url"),
};

/** Seals [plaintext] (string or bytes) with a 32-byte key. Returns the base64url box. */
export function seal(key, keyIdHex, plaintext, aad = PUSH_AAD, nonce = randomBytes(12)) {
	const cipher = createCipheriv("aes-256-gcm", key, nonce);
	cipher.setAAD(Buffer.from(aad, "utf8"));
	const ct = Buffer.concat([cipher.update(typeof plaintext === "string" ? Buffer.from(plaintext, "utf8") : plaintext), cipher.final()]);
	return b64u.enc(Buffer.concat([Buffer.from(keyIdHex, "hex"), nonce, ct, cipher.getAuthTag()]));
}

/** The keyId (hex) a box names, or null. */
export function boxKeyId(box) {
	if (typeof box !== "string" || !/^[A-Za-z0-9_-]{48,4000}$/.test(box)) return null;
	const raw = b64u.dec(box);
	return raw.length >= 36 ? raw.subarray(0, 8).toString("hex") : null;
}

/** Opens a box with [key]; the plaintext bytes, or null when it was not sealed with this key and AAD. */
export function open(key, box, aad = PUSH_AAD) {
	try {
		const raw = b64u.dec(box);
		if (raw.length < 36) return null;
		const decipher = createDecipheriv("aes-256-gcm", key, raw.subarray(8, 20));
		decipher.setAAD(Buffer.from(aad, "utf8"));
		decipher.setAuthTag(raw.subarray(raw.length - 16));
		return Buffer.concat([decipher.update(raw.subarray(20, raw.length - 16)), decipher.final()]);
	} catch {
		return null;
	}
}

/** Checks a registration body. `{ ok: true, reg }`, `{ ok: true, forget: keyId }` or `{ ok: false, error }`. */
export function checkRegistration(body) {
	if (!body || typeof body !== "object" || Array.isArray(body)) return { ok: false, error: "bad-request" };
	if (typeof body.keyId !== "string" || !KEY_ID_RE.test(body.keyId)) return { ok: false, error: "invalid-key-id" };
	if (body.token === null) return { ok: true, forget: body.keyId };
	const platform = body.platform;
	if (platform !== "apns" && platform !== "fcm") return { ok: false, error: "invalid-platform" };
	const re = platform === "apns" ? APNS_TOKEN_RE : FCM_TOKEN_RE;
	if (typeof body.token !== "string" || !re.test(body.token)) return { ok: false, error: "invalid-token" };
	let key;
	try {
		key = typeof body.key === "string" ? Buffer.from(body.key, "base64") : null;
	} catch {
		key = null;
	}
	if (!key || key.length !== 32) return { ok: false, error: "invalid-key" };
	const environment = platform === "apns" ? (body.environment === "sandbox" ? "sandbox" : "production") : null;
	return { ok: true, reg: { keyId: body.keyId, key: key.toString("base64"), platform, token: body.token, environment } };
}

/**
 * The notification plaintext (protocol note "Notification plaintext"). Shrinks the body, then the title, until
 * it fits MAX_PLAINTEXT_BYTES.
 */
export function buildPlaintext({ kind, title, body, pc, sid, ask, reply, at }) {
	const msg = { v: 1, kind: KINDS.has(kind) ? kind : "needs-you", title: line(title, 120), body: clean(body, 600), pc: line(pc, 60), at };
	const s = clean(sid, 120);
	if (s) msg.sid = s;
	if (ask && (ask.type === "approval" || ask.type === "phone-action") && typeof ask.id === "string" && ask.id.length <= 200) {
		msg.ask = { type: ask.type, id: ask.id };
	}
	if (reply && /^https:\/\/[^/\s]+$/.test(reply.url ?? "") && /^[0-9a-f]{32}$/.test(reply.room ?? "")) msg.reply = { url: reply.url, room: reply.room };
	let text = JSON.stringify(msg);
	while (Buffer.byteLength(text) > MAX_PLAINTEXT_BYTES && (msg.body.length > 0 || msg.title.length > 0)) {
		if (msg.body.length > 0) msg.body = msg.body.slice(0, Math.floor(msg.body.length / 2));
		else msg.title = msg.title.slice(0, Math.floor(msg.title.length / 2));
		text = JSON.stringify(msg);
	}
	return text;
}

/** `{ endpoint, url }` for the Worker, or null while not configured (https only). */
export function workerEndpoint(config) {
	const raw = config?.phonePush?.endpoint || config?.liveActivityPush?.endpoint || "";
	return typeof raw === "string" && /^https:\/\/[^/\s]+/.test(raw) ? raw.replace(/\/+$/, "") : null;
}

/**
 * @param {object} o
 * @param {string} o.dir            the plugin state directory (registrations survive restarts)
 * @param {string|null} o.endpoint  the Worker base URL (workerEndpoint(config)), null = inert
 * @param {() => string} [o.pcName]
 * @param {() => ({url: string, room: string}|null)} [o.reply]  where the phone may send lock-screen answers (T-35)
 */
export function createPhonePush({ dir, endpoint, pcName = () => "", reply = () => null, fetchImpl = globalThis.fetch, now = Date.now, logger = {}, timeoutMs = 10_000 } = {}) {
	/** keyId → { keyId, key (base64), platform, token, environment, at } */
	const regs = new Map();
	const seenAnswers = new Set(); // T-35: answers already used (replay)
	const file = dir ? join(dir, FILE) : null;
	const log = (m) => logger.info?.(`mobile-remote: [push] ${m}`);

	const load = () => {
		if (!file) return;
		try {
			const data = JSON.parse(readFileSync(file, "utf8"));
			for (const r of Array.isArray(data?.regs) ? data.regs : []) {
				const c = checkRegistration(r);
				if (c.ok && c.reg) regs.set(c.reg.keyId, { ...c.reg, at: Number(r.at) || 0 });
			}
		} catch {
			// No file yet, or unreadable: start empty (the phone registers again on its next connection).
		}
	};
	const save = () => {
		if (!file) return;
		try {
			mkdirSync(dir, { recursive: true });
			const tmp = `${file}.${process.pid}.tmp`;
			writeFileSync(tmp, JSON.stringify({ v: 1, regs: [...regs.values()] }), { mode: 0o600 });
			renameSync(tmp, file);
			try { chmodSync(file, 0o600); } catch { /* not every file system has modes */ }
		} catch (err) {
			log(`could not save registrations (${err?.code ?? "error"})`);
		}
	};
	load();

	const register = (reg) => {
		// The same phone re-keyed (reinstall, key reset): one registration per token.
		for (const [id, r] of regs) if (r.token === reg.token && id !== reg.keyId) regs.delete(id);
		regs.delete(reg.keyId);
		if (regs.size >= MAX_REGISTRATIONS) regs.delete([...regs.values()].sort((a, b) => a.at - b.at)[0].keyId);
		regs.set(reg.keyId, { ...reg, at: now() });
		save();
	};

	const sendOne = async (reg, text) => {
		const key = Buffer.from(reg.key, "base64");
		const body = { platform: reg.platform, token: reg.token, e: seal(key, reg.keyId, text) };
		if (reg.environment) body.environment = reg.environment;
		const res = await fetchImpl(`${endpoint}/api/push/notify`, {
			method: "POST",
			headers: { "content-type": "application/json", "user-agent": "dsh-mobile-remote" },
			body: JSON.stringify(body),
			signal: AbortSignal.timeout(timeoutMs),
		});
		return res.status;
	};

	return {
		/** Something to tell: there is a Worker and at least one phone registered. */
		get active() {
			return endpoint !== null && regs.size > 0;
		},
		get size() {
			return regs.size;
		},
		/** The registration a box names (or undefined). */
		registration: (keyId) => regs.get(keyId),

		/**
		 * T-35: a lock-screen answer the relay handed over (`{t:"answer", d}` on this PC's room). Returns
		 * `{ type, id, decision }` or null. Only a box sealed with a registered phone's key for this room opens;
		 * answers older than ANSWER_MAX_AGE_MS, from the future, or seen before are dropped (no replay).
		 */
		openAnswer(box, room) {
			const keyId = boxKeyId(box);
			const reg = keyId ? regs.get(keyId) : undefined;
			if (!reg || typeof room !== "string") return null;
			const raw = open(Buffer.from(reg.key, "base64"), box, ANSWER_AAD + room);
			if (!raw) return null;
			let a;
			try {
				a = JSON.parse(raw.toString("utf8"));
			} catch {
				return null;
			}
			const ok = a?.v === 1 && typeof a.id === "string" && a.id.length <= 200 && Number.isFinite(a.at)
				&& ((a.type === "approval" && (a.decision === "approve" || a.decision === "decline")) || (a.type === "phone-action" && a.decision === "cancel"));
			if (!ok || a.at < now() - ANSWER_MAX_AGE_MS || a.at > now() + 120_000) return null;
			const seenKey = `${keyId}:${a.type}:${a.id}`;
			if (seenAnswers.has(seenKey)) return null;
			seenAnswers.add(seenKey);
			if (seenAnswers.size > 256) seenAnswers.delete(seenAnswers.values().next().value);
			return { type: a.type, id: a.id, decision: a.decision };
		},

		/**
		 * One notification to every registered phone. `{ kind, title, body, sid?, ask? }`.
		 * Returns how many phones the Worker accepted it for (0 when inert).
		 */
		async notify(n) {
			if (endpoint === null || regs.size === 0) return 0;
			const text = buildPlaintext({ ...n, pc: pcName(), reply: n.ask ? reply() : null, at: now() });
			let delivered = 0;
			let dropped = false;
			await Promise.all([...regs.values()].map(async (reg) => {
				try {
					const status = await sendOne(reg, text);
					if (status === 200) delivered++;
					else if (status === 410) {
						regs.delete(reg.keyId); // the app was removed or the token rotated
						dropped = true;
					} else log(`${reg.platform} push refused (${status})`);
				} catch (err) {
					log(`${reg.platform} push failed (${err?.name ?? "error"})`);
				}
			}));
			if (dropped) save();
			return delivered;
		},

		/** `POST /push/register`: register `{platform, token, environment?, keyId, key}` or forget `{keyId, token: null}`. */
		async handle(req, res, method) {
			if (method !== "POST") return sendError(res, 405, "method-not-allowed"), true;
			let body;
			try {
				body = JSON.parse(await readBody(req, 8 * 1024));
			} catch (err) {
				return sendError(res, err?.status === 413 ? 413 : 400, err?.status === 413 ? "payload-too-large" : "invalid-json"), true;
			}
			const c = checkRegistration(body);
			if (!c.ok) return sendError(res, 400, c.error), true;
			if (c.forget) {
				if (regs.delete(c.forget)) save();
			} else register(c.reg);
			return sendJson(res, 200, { ok: true, configured: endpoint !== null, actions: reply() !== null }), true;
		},
	};
}

/**
 * T-35: where the phone may send lock-screen answers: this PC's room on its relay, when remote access is on.
 * `wss://host[/path]` → `https://host` (the relay's HTTP entry is on the same host). Null otherwise.
 */
export function replyTarget(relay) {
	if (!relay?.remote || !/^[0-9a-f]{32}$/.test(relay.identity?.roomId ?? "")) return null;
	const m = /^wss:\/\/([^/\s?#]+)/.exec(relay.urls?.[0] ?? "");
	return m ? { url: `https://${m[1]}`, room: relay.identity.roomId } : null;
}

/** The lock-screen text of a phone action (T-35): the agent's own words, with a symbol per kind. */
export function phoneActionText(frame) {
	const a = frame?.args ?? {};
	const icon = { add_reminder: "⏰", add_event: "📅", set_alarm: "⏰", set_timer: "⏱", open_link: "🔗" }[frame?.action] ?? "📱";
	const what =
		frame?.action === "add_reminder" ? `${a.title ?? ""} · ${a.at ?? ""}`
		: frame?.action === "add_event" ? `${a.title ?? ""} · ${a.start ?? ""}`
		: frame?.action === "set_alarm" ? `${a.time ?? ""}${a.label ? ` · ${a.label}` : ""}`
		: frame?.action === "set_timer" ? `${Math.round((a.seconds ?? 0) / 60)} min${a.label ? ` · ${a.label}` : ""}`
		: frame?.action === "open_link" ? String(a.url ?? "")
		: "";
	const label = { add_reminder: "Add reminder", add_event: "Add event", set_alarm: "Set alarm", set_timer: "Set timer", open_link: "Open link" }[frame?.action] ?? "Phone action";
	return { title: `${icon} ${label}`, body: `${what}?` };
}

/**
 * T-35 wiring in one call (lib/index.js): lock-screen answers from the relay → the pending approval or phone
 * action. `approve(id, outcome)` and `cancelPhoneAction(id)` return whether something was pending.
 */
export function attachPushAnswers({ connector, phonePush, room, approve, cancelPhoneAction, logger = {} }) {
	if (typeof connector?.onAnswer !== "function") return () => {};
	return connector.onAnswer((box) => {
		const a = phonePush.openAnswer(box, room());
		if (!a) return void logger.info?.("mobile-remote: [push] lock-screen answer dropped (not ours, old or replayed)");
		const done = a.type === "approval" ? approve(a.id, a.decision === "approve" ? "allowed-once" : "rejected") : cancelPhoneAction(a.id);
		logger.info?.(`mobile-remote: [push] lock-screen ${a.type} ${a.decision} → ${done ? "applied" : "no longer pending"}`);
	});
}
