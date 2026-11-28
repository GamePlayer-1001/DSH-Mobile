/**
 * Which phones can answer phone actions (T-41).
 *
 * The app announces it with `x-dsh-phone-actions: 1` (header, or the same name in the query) on its events stream
 * (and on `/api/bootstrap`, which only tells the plugin nothing: only open streams count). A phone from before
 * this header never announces, so it never makes the plugin offer `phone_*` tools it cannot answer.
 *
 * The tracker counts open announcing streams. `active()` is true while one is open and for `graceMs` after the
 * last one closed: phones reconnect all the time (network change, app switch), and the agent's tool list must
 * not flap with them (a changed tool list also costs the model's prompt cache).
 */
export const ANNOUNCE_HEADER = "x-dsh-phone-actions";
export const GRACE_MS = 60_000;

/** @param {{ headers?: object, url?: string }} req */
export const isAnnounced = (req, name = ANNOUNCE_HEADER) => {
	const header = req?.headers?.[name];
	if ((Array.isArray(header) ? header[0] : header) === "1") return true;
	try { return new URL(String(req?.url ?? ""), "http://x").searchParams.get(name) === "1"; } catch { return false; }
};

/**
 * @param {object} o
 * @param {() => void} [o.onActive] 0 → 1 phones while no grace is running
 * @param {() => void} [o.onIdle] the grace after the last phone ran out
 * @param {string} [o.header] the announcement header (T-52's toolbox uses its own, `x-dsh-toolbox`)
 */
export const createCapableTracker = ({ onActive, onIdle, header = ANNOUNCE_HEADER, graceMs = GRACE_MS, setTimer = setTimeout, clearTimer = clearTimeout } = {}) => {
	const streams = new Set();
	let timer = null;
	let disposed = false;
	const active = () => streams.size > 0 || timer !== null;
	const detach = (res) => {
		if (!streams.delete(res) || streams.size > 0 || disposed) return;
		timer = setTimer(() => { timer = null; if (!disposed) onIdle?.(); }, graceMs);
		timer.unref?.();
	};
	return {
		active,
		count: () => streams.size,
		/** One open events stream of a phone that announced. Returns false when it did not. */
		attach(res, req) {
			if (disposed || streams.has(res) || !isAnnounced(req, header)) return false;
			const wasActive = active();
			if (timer !== null) { clearTimer(timer); timer = null; }
			streams.add(res);
			res.on("close", () => detach(res));
			res.on("error", () => detach(res));
			if (!wasActive) onActive?.();
			return true;
		},
		dispose() {
			disposed = true;
			if (timer !== null) clearTimer(timer);
			timer = null;
			streams.clear();
		},
	};
};
