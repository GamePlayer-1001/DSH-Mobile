/**
 * P2P signalling messages (T-26).
 *
 * The phone and the PC set up a direct (WebRTC) connection by trading an offer, an answer and ICE
 * candidates. Those carry the users' IP addresses, so they never travel in the clear: the phone opens
 * a **signal connection** to the PC's relay room (`/v1/guest/<room>?mode=signal&v=2`), runs the same
 * Noise IK handshake as a normal session (with `mode:"signal"` in the encrypted handshake payload), and
 * each message is one mux SIGNAL frame (see ./mux.js) inside one Noise transport message. The relay
 * only counts and measures those frames (relay/hub.js "信令模式"); it cannot read them.
 *
 * Message (JSON, after decryption):
 *   {"t":"sig","k":"offer"|"answer"|"ice"|"bye","sdp"?:string,"cand"?:object|null,"id":<int>}
 *   - `offer` / `answer` carry `sdp`; `ice` carries `cand` (null = end of candidates); `bye` ends the
 *     connection (the phone then closes the socket with 1000).
 *   - `id` is the sender's own counter (0, 1, 2, …), so the receiver can spot a duplicate.
 *   - `offer` may carry `ice` (T-48): `[{urls:[…], username?, credential?}]`, the STUN/TURN servers the phone was
 *     given for this attempt (a subscriber's short-lived TURN credentials for our Hong Kong coturn). The PC uses
 *     them alongside its own STUN. At most 4 servers × 6 URLs, `stun:` / `turn:` / `turns:` only; anything
 *     else makes the message malformed. Older PCs drop the field (and simply don't use TURN).
 *
 * Budget (the relay closes with 4431 `signal-budget` past any of these; both ends keep below them):
 * 48 frames each way per connection (the Noise handshake message counts), ≤ 4 KiB per frame as the
 * relay sees it, 90 s per connection, and 8 signal connections per room per hour.
 */
import { MuxError } from "./mux.js";

export const SIGNAL_KINDS = Object.freeze(["offer", "answer", "ice", "bye"]);
export const SIGNAL_BUDGET = Object.freeze({ frames: 48, frameBytes: 4 * 1024, lifetimeMs: 90_000, perHour: 8 });
/** Noise tag (16) + mux frame header (5): what a SIGNAL frame adds to its JSON on the wire. */
export const SIGNAL_OVERHEAD = 16 + 5;
/** The largest encoded message that still fits one relay frame. */
export const MAX_SIGNAL_JSON = SIGNAL_BUDGET.frameBytes - SIGNAL_OVERHEAD;
/** The close code the relay uses when a signal connection runs out of budget. */
export const CLOSE_SIGNAL_BUDGET = 4431;

const enc = new TextEncoder();
const dec = new TextDecoder();

const ICE_URL_RE = /^(stun|turn|turns):[^\s]{1,250}$/;
const ICE_TEXT_MAX = 256;

/** The `ice` list of an offer (T-48). Throws MuxError when it is not one. */
export function normalizeIceServers(list) {
	if (!Array.isArray(list) || list.length > 4) throw new MuxError("bad ice servers");
	return list.map((s) => {
		if (!s || typeof s !== "object" || Array.isArray(s)) throw new MuxError("bad ice server");
		const urls = typeof s.urls === "string" ? [s.urls] : s.urls;
		if (!Array.isArray(urls) || urls.length === 0 || urls.length > 6 || !urls.every((u) => typeof u === "string" && ICE_URL_RE.test(u))) throw new MuxError("bad ice server urls");
		const out = { urls: [...urls] };
		for (const k of ["username", "credential"]) {
			if (s[k] === undefined) continue;
			if (typeof s[k] !== "string" || s[k].length > ICE_TEXT_MAX) throw new MuxError("bad ice server credential");
			out[k] = s[k];
		}
		return out;
	});
}

/** Checks and normalises a message (unknown fields are dropped). Throws MuxError when it is not one. */
export function normalizeSignal(msg) {
	if (!msg || typeof msg !== "object" || msg.t !== "sig") throw new MuxError("bad signal message");
	if (!SIGNAL_KINDS.includes(msg.k)) throw new MuxError("bad signal kind");
	if (!Number.isInteger(msg.id) || msg.id < 0 || msg.id > 0x7fffffff) throw new MuxError("bad signal id");
	const out = { t: "sig", k: msg.k, id: msg.id };
	if (msg.k === "offer" || msg.k === "answer") {
		if (typeof msg.sdp !== "string" || msg.sdp.length === 0) throw new MuxError("signal without sdp");
		out.sdp = msg.sdp;
	}
	if (msg.k === "offer" && msg.ice !== undefined) out.ice = normalizeIceServers(msg.ice);
	if (msg.k === "ice") {
		if (msg.cand !== null && (typeof msg.cand !== "object" || Array.isArray(msg.cand))) throw new MuxError("bad ice candidate");
		out.cand = msg.cand ?? null;
	}
	return out;
}

/** Message → the SIGNAL frame payload. Throws when it is malformed or too large for one relay frame. */
export function encodeSignal(msg) {
	const bytes = enc.encode(JSON.stringify(normalizeSignal(msg)));
	if (bytes.length > MAX_SIGNAL_JSON) throw new MuxError("signal message too large");
	return bytes;
}

/** SIGNAL frame payload → message. Throws MuxError on anything else. */
export function decodeSignal(bytes) {
	if (bytes.length > MAX_SIGNAL_JSON) throw new MuxError("signal message too large");
	let msg;
	try {
		msg = JSON.parse(dec.decode(bytes));
	} catch {
		throw new MuxError("bad signal json");
	}
	return normalizeSignal(msg);
}
