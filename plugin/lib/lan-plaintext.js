/**
 * Retiring the plaintext LAN token (T-25 / T-71, D-14(d); audit 2026-12-02).
 *
 * The LAN bridge (lib/index.js, 0.0.0.0:<lanBridge.port>) used to accept `x-mobile-token` over plain HTTP for every
 * route. Anyone on the same Wi-Fi who sees one request has the token, and the token reads any file (`/files`) and
 * registers a push key (`/push/register`, which then receives notification text and may answer approvals from the
 * lock screen). Apps that know the encrypted LAN path (`/v1/lan`, Noise, the desktop's default QR since T-71) never
 * send it; only phones still paired through the old "address + token" QR do.
 *
 * A request is "plaintext LAN" when it authenticated with the token, did not come through a Noise session (relay or
 * `/v1/lan`) and its real source (the bridge's client-ip header, else the socket) is not this computer. This decides
 * what such a request may do, and only while the encrypted path exists (otherwise nothing changes):
 *
 *   lanBridge.plainToken = "allow"   the old behaviour (an owner's explicit escape hatch).
 *                         "refuse"  every plaintext LAN request is refused.
 *                         "auto"    (default) never the file routes or push registration; everything else only on an
 *                                   install that may still have such a phone ("legacy"). A new install (the token was
 *                                   generated at this start and nothing was recorded before) starts "retired". A legacy
 *                                   install retires itself once a phone is paired with a key and no plaintext request
 *                                   has been accepted for RETIRE_AFTER_MS.
 * The state is `<state dir>/lan-plaintext.json` ({v:1, state, lastPlainAt}); a write error only logs.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const RETIRE_AFTER_MS = 30 * 24 * 3_600_000;
const SAVE_EVERY_MS = 3_600_000;
const FILE = "lan-plaintext.json";
export const PLAIN_TOKEN_MODES = Object.freeze(["auto", "allow", "refuse"]);

/** Routes a plaintext LAN token never reaches while the encrypted path exists ("auto" and "refuse"). */
export function isSensitivePlainRoute(rest) {
	return rest === "/files" || rest.startsWith("/files/") || rest === "/directories" || rest === "/push/register";
}

export const PLAIN_REFUSED_DETAIL =
	"这台电脑只接受局域网加密连接：请把 App 更新到最新版，然后在电脑上重新扫描「连接移动端设备」的二维码 / " +
	"this computer accepts only the encrypted local connection: update the app, then scan the computer's pairing QR code again";

/**
 * @param {{ mode?: string, dir?: string|null, tokenGenerated?: boolean, relayPaired?: () => number,
 *           now?: () => number, log?: (m: string) => void }} o
 */
export function createPlainLanPolicy({ mode = "auto", dir = null, tokenGenerated = false, relayPaired = () => 0, now = Date.now, log = () => {} } = {}) {
	if (!PLAIN_TOKEN_MODES.includes(mode)) mode = "auto";
	const file = dir ? join(dir, FILE) : null;
	let state = null;
	let lastPlainAt = 0;
	let savedAt = 0;
	let warned = false;
	const save = () => {
		if (!file) return;
		savedAt = now();
		try {
			mkdirSync(dir, { recursive: true, mode: 0o700 });
			const tmp = `${file}.${process.pid}.tmp`;
			writeFileSync(tmp, `${JSON.stringify({ v: 1, state, lastPlainAt })}\n`, { mode: 0o600 });
			renameSync(tmp, file);
		} catch (e) {
			log(`lan: ${FILE} could not be saved (${e?.code ?? e?.message ?? e})`);
		}
	};
	try {
		const raw = file ? JSON.parse(readFileSync(file, "utf8")) : null;
		if (raw?.v === 1 && (raw.state === "legacy" || raw.state === "retired")) {
			state = raw.state;
			lastPlainAt = Number.isFinite(raw.lastPlainAt) ? raw.lastPlainAt : 0;
		}
	} catch {
		/* no record yet */
	}
	if (state === null) {
		// First start with this code. A token generated just now means no phone can hold it yet: a new install.
		// Anything else (an existing token file, a token the owner configured) may have plaintext phones.
		state = tokenGenerated ? "retired" : "legacy";
		lastPlainAt = now();
		save();
	}
	const retireIfIdle = () => {
		if (state === "legacy" && relayPairedSafe() > 0 && now() - lastPlainAt >= RETIRE_AFTER_MS) {
			state = "retired";
			log("lan: no plaintext-token request for 30 days and a phone is paired with a key: the plaintext LAN token is retired");
			save();
		}
	};
	function relayPairedSafe() {
		try { return Number(relayPaired()) || 0; } catch { return 0; }
	}
	return {
		mode,
		get state() { retireIfIdle(); return state; },
		/**
		 * May a plaintext LAN request for [rest] go on? `encrypted`: the encrypted LAN path is offered right now.
		 * @returns {null | "sensitive" | "retired"} null = allowed; otherwise why it is refused.
		 */
		check(rest, { encrypted }) {
			if (mode === "allow" || !encrypted) return null;
			const why = mode === "refuse" ? "retired" : isSensitivePlainRoute(rest) ? "sensitive" : (retireIfIdle(), state === "retired" ? "retired" : null);
			if (why && !warned) {
				warned = true;
				log(`lan: refused a plaintext-token request from the local network (${why}); phones should use the encrypted LAN path`);
			}
			return why;
		},
		/** A plaintext LAN request was let through: the install still has such a phone. */
		noteAccepted() {
			lastPlainAt = now();
			if (now() - savedAt >= SAVE_EVERY_MS) save();
		},
	};
}
