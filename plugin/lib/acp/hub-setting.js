/**
 * The user's own choice for the Agent Hub master switch and team discussion (R5, 0.35-hub-panel).
 *
 * The config (`agentHub.enabled`, `agentHub.roundtable`, both off by default) is one source; what the user
 * switches in the plugin's desktop panel is kept in `<state dir>/agent-hub.json` and wins over it, the same way
 * keep-awake keeps its saved choice. Nothing saved = no file and no change from 3.5.x.
 *
 * The hub is created once, when DSH starts, so a changed choice needs a restart: `status()` reports what the hub
 * was created with (`running`) and whether the saved choice differs from it (`restartRequired`).
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { mobileRemoteStateDir } from "../auto-config.js";

const FILE = "agent-hub.json";

/** Read the saved choice; anything missing, unreadable or of the wrong shape counts as "nothing saved". */
export function readHubSetting(dir = mobileRemoteStateDir()) {
	try {
		const raw = JSON.parse(readFileSync(join(dir, FILE), "utf8"));
		if (raw?.v !== 1) return {};
		const saved = {};
		if (typeof raw.enabled === "boolean") saved.enabled = raw.enabled;
		if (typeof raw.roundtable === "boolean") saved.roundtable = raw.roundtable;
		return saved;
	} catch {
		return {};
	}
}

/** Atomic write, mode 0600. Throws when the folder is not writable; the caller answers 500. */
export function writeHubSetting(saved, dir = mobileRemoteStateDir()) {
	const out = { v: 1 };
	if (typeof saved?.enabled === "boolean") out.enabled = saved.enabled;
	if (typeof saved?.roundtable === "boolean") out.roundtable = saved.roundtable;
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	const file = join(dir, FILE);
	const tmp = `${file}.${process.pid}.tmp`;
	writeFileSync(tmp, `${JSON.stringify(out)}\n`, { mode: 0o600 });
	renameSync(tmp, file);
	return out;
}

/** The two values that count: the config overridden by what the user saved; team discussion only with the Hub on. */
export function effectiveHubSwitches(configAgentHub, saved = {}) {
	const enabled = typeof saved.enabled === "boolean" ? saved.enabled : configAgentHub?.enabled === true;
	const roundtable = typeof saved.roundtable === "boolean" ? saved.roundtable : configAgentHub?.roundtable === true;
	return { enabled, roundtable: enabled && roundtable };
}

/** `agentHub` config with the two switches resolved; every other key is untouched. */
export function resolveHubConfig(configAgentHub, saved = {}) {
	return { ...(configAgentHub ?? {}), ...effectiveHubSwitches(configAgentHub, saved) };
}

/**
 * The setting for one plugin run: what it started with and the saved choice, read once at start.
 * `resolved` goes to the hub; `status()` and `save()` serve the desktop route.
 */
export function createHubSetting({ configAgentHub, dir = mobileRemoteStateDir() } = {}) {
	const started = readHubSetting(dir);
	const resolved = resolveHubConfig(configAgentHub, started);
	const running = { enabled: resolved.enabled === true, roundtable: resolved.roundtable === true };
	let saved = started;
	function status() {
		const now = effectiveHubSwitches(configAgentHub, saved);
		return { enabled: now.enabled, roundtable: now.roundtable, running: { ...running }, restartRequired: now.enabled !== running.enabled || now.roundtable !== running.roundtable };
	}
	return {
		resolved,
		status,
		/** Merge a change ({ enabled?, roundtable? }) into the saved choice, write it, and return the new status. */
		save(change) {
			const next = { ...saved };
			if (typeof change?.enabled === "boolean") next.enabled = change.enabled;
			if (typeof change?.roundtable === "boolean") next.roundtable = change.roundtable;
			saved = writeHubSetting(next, dir);
			return status();
		},
	};
}
