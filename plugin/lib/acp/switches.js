/**
 * Per-agent switches, set by the user and enforced on this computer (T-89, plan §5.13, D23).
 *
 *   connect     "allowed to connect to the phone": the phone may see the agent, list and start its sessions and get
 *               its approvals. Off by default.
 *   roundtable  "allowed into the team discussion": the agent may join a discussion, take assigned work and be
 *               delegated to (T-93–T-96). Off by default, and only on while `connect` is on (turning `connect` off
 *               turns it off too). DSH itself is the exception (owner 2026-11-28): its roundtable switch starts on and
 *               can be turned off per computer; DSH is always connected (it is the app's own agent).
 *
 * Stored in `~/.dsh/acp/switches.json` (atomic write, mode 0600). The file may also change under us (the
 * `dsh-mobile-agents` command line, lib/acp/cli.js): `watch()` notices within half a second, and every change, from
 * either side, goes to the `onChange` listeners, which end processes and answer approvals (lib/acp/wire.js).
 * Every writer changes the file under `switches.json.lock` and starts from the file itself, not from its own copy, so
 * a change another writer saved meanwhile is kept (audit 12-02: a time stamp alone misses one on a coarse clock).
 */
import { chmodSync, closeSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { acpDir } from "./registry.js";

export const DSH_AGENT_ID = "dsh";
/** A registry agent id, the one spelling every Agent Hub route and file accepts. */
export const AGENT_ID = /^[a-z0-9][a-z0-9._-]{0,79}$/i;
const ID = AGENT_ID;
const MAX_AGENTS = 500;
/** How long a writer waits for another one's lock, and when a lock is taken as left by a writer that died. */
const LOCK_WAIT_MS = 2000;
const LOCK_STALE_MS = 10_000;
const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

const switchesFile = (dir = acpDir()) => join(dir, "switches.json");

/** The switches of one agent, from what is stored (or nothing). */
export function effectiveSwitches(id, stored) {
	if (id === DSH_AGENT_ID) return { connect: true, roundtable: stored?.roundtable !== false };
	const connect = stored?.connect === true;
	return { connect, roundtable: connect && stored?.roundtable === true };
}

/**
 * Is the agent visible to this kind of device? A phone sees the agents allowed to connect; a computer paired as a
 * team-discussion host (T-94) sees only those allowed into the discussion.
 */
export function visibleTo(kind, switches) {
	if (kind === "phone") return switches.connect;
	if (kind === "computer") return switches.connect && switches.roundtable;
	return false;
}

function readStore(file) {
	try {
		const raw = JSON.parse(readFileSync(file, "utf8"));
		if (raw?.v !== 1 || !raw.agents || typeof raw.agents !== "object") return {};
		const out = {};
		for (const [id, s] of Object.entries(raw.agents).slice(0, MAX_AGENTS)) {
			if (!ID.test(id) || !s || typeof s !== "object") continue;
			out[id] = { connect: s.connect === true, roundtable: s.roundtable === true };
			if (id === DSH_AGENT_ID) out[id] = { roundtable: s.roundtable !== false };
		}
		return out;
	} catch {
		return {}; // missing or damaged: everything off (except DSH's roundtable), never "everything on"
	}
}

/** `cur` with `change` applied: `roundtable: true` needs `connect`; `connect: false` turns `roundtable` off too. */
function nextSwitches(id, cur, change) {
	if (id === DSH_AGENT_ID) return { roundtable: typeof change.roundtable === "boolean" ? change.roundtable : cur.roundtable };
	const connect = typeof change.connect === "boolean" ? change.connect : cur.connect;
	return { connect, roundtable: connect && (typeof change.roundtable === "boolean" ? change.roundtable : cur.roundtable) };
}

const mtimeOf = (file) => {
	try {
		return statSync(file).mtimeMs;
	} catch {
		return 0;
	}
};

export class SwitchStore {
	constructor({ dir = acpDir() } = {}) {
		this.dir = dir;
		this.file = switchesFile(dir);
		this.listeners = new Set();
		this.stored = readStore(this.file);
		this.mtime = mtimeOf(this.file);
		this.timer = null;
	}

	/** Re-read the file if it changed on disk (the command line); report what changed. */
	refresh() {
		const m = mtimeOf(this.file);
		if (m === this.mtime) return;
		this.mtime = m;
		const before = this.stored;
		this.stored = readStore(this.file);
		this.#emitDiff(before, this.stored);
	}

	#emitDiff(before, after) {
		const ids = new Set([...Object.keys(before), ...Object.keys(after)]);
		for (const id of ids) {
			const a = effectiveSwitches(id, before[id]);
			const b = effectiveSwitches(id, after[id]);
			if (a.connect !== b.connect || a.roundtable !== b.roundtable) for (const fn of this.listeners) fn(id, b, a);
		}
	}

	get(id) {
		return effectiveSwitches(id, this.stored[id]);
	}

	/**
	 * Change an agent's switches. `roundtable: true` needs `connect`; `connect: false` turns `roundtable` off too.
	 * Returns the new switches.
	 */
	set(id, change) {
		if (!ID.test(String(id))) throw Object.assign(new Error("bad agent id"), { code: "bad-agent" });
		const before = this.stored;
		let after = null;
		let unlock = null;
		try {
			unlock = this.#lock();
			const disk = readStore(this.file); // under the lock: what any writer saved last
			after = { ...disk, [id]: nextSwitches(id, effectiveSwitches(id, disk[id]), change) };
			this.#persist(after);
		} catch (err) {
			// Not saved (read-only home, disk full, EPERM on rename, a lock never freed): memory and processes must still
			// agree (audit F5). Taking a right away applies at once (the listeners end the processes); granting one is not done.
			after ??= { ...before, [id]: nextSwitches(id, this.get(id), change) };
			const was = effectiveSwitches(id, before[id]);
			const now = effectiveSwitches(id, after[id]);
			const restricts = (!now.connect || was.connect) && (!now.roundtable || was.roundtable);
			if (restricts) {
				this.stored = { ...before, [id]: after[id] };
				this.#emitDiff(before, this.stored);
			}
			throw Object.assign(new Error(`switches not saved (${err?.code ?? "error"})`), { code: "switches-not-saved", applied: restricts, switches: this.get(id) });
		} finally {
			unlock?.();
		}
		this.stored = after;
		this.#emitDiff(before, after);
		return this.get(id);
	}

	/** Take `switches.json.lock` (a file created exclusively); returns its release. */
	#lock() {
		mkdirSync(this.dir, { recursive: true, mode: 0o700 });
		const lock = `${this.file}.lock`;
		const deadline = Date.now() + LOCK_WAIT_MS;
		for (;;) {
			try {
				closeSync(openSync(lock, "wx", 0o600));
				return () => rmSync(lock, { force: true });
			} catch (err) {
				if (err?.code !== "EEXIST") throw err;
			}
			try {
				if (Date.now() - statSync(lock).mtimeMs > LOCK_STALE_MS) {
					rmSync(lock, { force: true }); // its writer died: no write takes this long
					continue;
				}
			} catch {
				continue; // released meanwhile
			}
			if (Date.now() > deadline) throw Object.assign(new Error("switches.json is locked"), { code: "switches-locked" });
			pause(10);
		}
	}

	#persist(agents) {
		mkdirSync(this.dir, { recursive: true, mode: 0o700 });
		const tmp = `${this.file}.${process.pid}.${Date.now().toString(36)}.tmp`;
		try {
			writeFileSync(tmp, `${JSON.stringify({ v: 1, agents }, null, 1)}\n`, { mode: 0o600 });
			renameSync(tmp, this.file);
		} catch (err) {
			rmSync(tmp, { force: true });
			throw err;
		}
		try {
			chmodSync(this.file, 0o600);
		} catch {
			/* Windows */
		}
		this.mtime = mtimeOf(this.file);
	}

	/** `fn(id, now, before)` on every change. Returns the unsubscribe function. */
	onChange(fn) {
		this.listeners.add(fn);
		return () => this.listeners.delete(fn);
	}

	/** Poll the file for changes made by the command line (every `everyMs`; within the 1 s rule of T-89). */
	watch(everyMs = 400) {
		if (this.timer) return;
		this.timer = setInterval(() => this.refresh(), everyMs);
		this.timer.unref?.();
	}

	stop() {
		if (this.timer) clearInterval(this.timer);
		this.timer = null;
	}
}
