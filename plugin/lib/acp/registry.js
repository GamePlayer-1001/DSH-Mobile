/**
 * The official ACP registry, and which of its agents are installed on this computer (T-88, plan §5.13, D22).
 *
 * Agents come from the registry, never from a hard-coded list (D22). The registry is read from its CDN at most once
 * a day and cached in `~/.dsh/acp/registry.json`; offline (or when the CDN answers nonsense) the last cache is used,
 * and without one the snapshot bundled with the plugin (`registry-snapshot.json`, made by
 * tools/acp-registry-snapshot.mjs). Fetching it sends nothing about this computer: a plain GET of a public file.
 *
 * Matching: the registry says how to *distribute* an agent (npx package, binary archive, uvx), not what its command
 * is called once installed. So each entry gets a list of command names (a small table for the ones whose name differs
 * from the package, else the binary's or the package's name), and those are looked up on PATH plus the usual install
 * folders, in-process (the equivalent of `which` / `where`, PATHEXT on Windows). The `codex` inside ChatGPT.app counts.
 * We never install an agent: one that isn't found is "not installed" (D22, "no bundled agent binaries").
 *
 * Trust: the CDN registry (and its cache) is remote data. It is used for discovery and names only. What decides a
 * command line (the command names looked up, the arguments, the environment) comes only from the snapshot bundled
 * with the plugin (`trusted`); an id that is not in it is not listed at all. Even there, a name that is a shell or an
 * interpreter is never looked up, and only the environment keys in `SAFE_ENV_KEYS` are passed on.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const REGISTRY_URL = "https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json";
const REGISTRY_MAX_AGE_MS = 24 * 3600_000;
const FETCH_TIMEOUT_MS = 8_000;
const MAX_AGENTS = 500;
const MAX_REGISTRY_BYTES = 4 * 1024 * 1024;

const here = dirname(fileURLToPath(import.meta.url));
export const SNAPSHOT_FILE = join(here, "registry-snapshot.json");

/** The DSH home (`$DSH_HOME`, default `~/.dsh`): the same rule as lib/auto-config.js. */
export function dshHome(env = process.env, home = homedir()) {
	return typeof env.DSH_HOME === "string" && env.DSH_HOME.trim() !== "" ? env.DSH_HOME : join(home, ".dsh");
}
/** `~/.dsh/acp`: registry cache, adapters, switches. */
export function acpDir(env = process.env, home = homedir()) {
	return join(dshHome(env, home), "acp");
}

/**
 * Command names for registry ids whose installed command is not the package's or binary's own name.
 * `adapter: true` = the registry entry is an adapter (claude-agent-acp, codex-acp) and the command is the agent under it.
 */
export const COMMAND_HINTS = Object.freeze({
	"claude-acp": { commands: ["claude"], adapter: true },
	"codex-acp": { commands: ["codex"], adapter: true },
	gemini: { commands: ["gemini"] },
	"github-copilot-cli": { commands: ["copilot"] },
	"qwen-code": { commands: ["qwen"] },
	cursor: { commands: ["cursor-agent"] },
	"factory-droid": { commands: ["droid"] },
	"grok-build": { commands: ["grok"] },
	qoder: { commands: ["qodercli"] },
	"codebuddy-code": { commands: ["codebuddy"] },
	"kimi-code": { commands: ["kimi-code"] },
	kiro: { commands: ["kiro-cli"] },
	"cortex-code": { commands: ["cortex"] },
	"mistral-vibe": { commands: ["vibe-acp"] },
	"opencode-v2": { commands: [] }, // the same `opencode` command as "opencode": listed once
});

/**
 * Installed commands that differ from the registry's own: when none of an entry's commands is found, these are tried
 * in order and the agent is started with their arguments (Antigravity ships as `agy`, and `agy acp` is its ACP server).
 */
const ALTERNATE_COMMANDS = Object.freeze({
	"antigravity-acp": [{ command: "agy", args: ["acp"] }],
});

/** Commands we never start as an agent, whatever a registry says: shells, interpreters and launchers. */
const REFUSED_COMMANDS = Object.freeze(new Set([
	"sh", "bash", "zsh", "fish", "dash", "ksh", "csh", "tcsh", "ash", "busybox", "env", "xargs", "nohup", "sudo", "doas", "su", "exec", "eval",
	"cmd", "command", "powershell", "pwsh", "wscript", "cscript", "mshta", "rundll32", "regsvr32", "start",
	"node", "nodejs", "deno", "bun", "npx", "npm", "pnpm", "yarn", "uvx", "uv", "pip", "pipx",
	"python", "python2", "python3", "py", "pythonw", "perl", "ruby", "irb", "php", "lua", "luajit", "tclsh", "wish", "osascript", "java", "jshell", "awk", "gawk", "sed",
	"open", "curl", "wget", "ssh", "scp", "nc", "ncat", "socat", "git",
]));
/** Is this command name (or path) a shell / interpreter / launcher? Versioned names (`python3.12`, `node22`) count. */
export function isRefusedCommand(cmd) {
	const n = baseName(cmd).toLowerCase();
	return REFUSED_COMMANDS.has(n) || REFUSED_COMMANDS.has(n.replace(/[\d.]+$/, "")) || REFUSED_COMMANDS.has(n.replace(/-[\d.]+$/, ""));
}
/** The only environment keys an agent's launch may set (those the bundled registry uses). */
const SAFE_ENV_KEYS = Object.freeze(new Set([
	"AUGMENT_DISABLE_AUTO_UPDATE", "DROID_DISABLE_AUTO_UPDATE", "FACTORY_DROID_AUTO_UPDATE_ENABLED", "FAST_AGENT_MODEL",
	"MUSE_EXPERIMENTAL_ACP", "VT_ACP_ENABLED", "VT_ACP_ZED_ENABLED",
]));

const str = (v, max = 200) => (typeof v === "string" ? v.slice(0, max) : "");
const strArr = (v, max = 32) => (Array.isArray(v) ? v.filter((x) => typeof x === "string" && x.length <= 400).slice(0, max) : []);
const strMap = (v) => {
	if (!v || typeof v !== "object" || Array.isArray(v)) return {};
	const out = {};
	for (const [k, val] of Object.entries(v).slice(0, 32)) if (SAFE_ENV_KEYS.has(k) && typeof val === "string") out[k] = val.slice(0, 400);
	return out;
};
const launchPart = (d) => (d && typeof d === "object" ? { args: strArr(d.args), env: strMap(d.env) } : null);

/** Normalise one registry document (the CDN's or the snapshot). Returns `null` when it is not a registry. */
export function parseRegistry(doc) {
	if (!doc || typeof doc !== "object" || !Array.isArray(doc.agents)) return null;
	const agents = [];
	const seen = new Set();
	for (const a of doc.agents.slice(0, MAX_AGENTS)) {
		const id = str(a?.id, 80);
		if (!/^[a-z0-9][a-z0-9._-]*$/i.test(id) || seen.has(id)) continue;
		const dist = a.distribution && typeof a.distribution === "object" ? a.distribution : {};
		const entry = { id, name: str(a.name, 80) || id, version: str(a.version, 40), description: str(a.description, 200), distribution: {} };
		if (dist.npx && typeof dist.npx.package === "string") entry.distribution.npx = { package: str(dist.npx.package, 214), ...launchPart(dist.npx) };
		if (dist.uvx && typeof dist.uvx.package === "string") entry.distribution.uvx = { package: str(dist.uvx.package, 214), ...launchPart(dist.uvx) };
		if (dist.binary && typeof dist.binary === "object") {
			const binary = {};
			for (const [platform, d] of Object.entries(dist.binary).slice(0, 16)) {
				if (!/^[a-z0-9_-]+$/.test(platform) || typeof d?.cmd !== "string") continue;
				binary[platform] = { cmd: str(d.cmd, 300), ...launchPart(d) };
			}
			if (Object.keys(binary).length > 0) entry.distribution.binary = binary;
		}
		if (Object.keys(entry.distribution).length === 0) continue;
		seen.add(id);
		agents.push(entry);
	}
	return agents.length > 0 ? { version: str(doc.version, 20) || "1", agents } : null;
}

/** This computer's key in the registry's `binary` map (`darwin-aarch64`, `windows-x86_64` …). */
export function registryPlatform(platform = process.platform, arch = process.arch) {
	const os = platform === "win32" ? "windows" : platform;
	const cpu = arch === "arm64" ? "aarch64" : arch === "x64" ? "x86_64" : arch;
	return `${os}-${cpu}`;
}

const baseName = (cmd) => String(cmd).split(/[\\/]/).pop().replace(/\.(exe|cmd|bat|par)$/i, "");
const packageName = (spec) => {
	const s = String(spec).replace(/^@[^/]+\//, "");
	return s.replace(/[@=]{1,2}[^@=]*$/, "");
};

/** The commands that mean "this agent is installed", and whether the entry is an adapter over that command. */
export function commandsFor(entry) {
	const hint = COMMAND_HINTS[entry.id];
	if (hint) return { commands: [...hint.commands], adapter: Boolean(hint.adapter) };
	const names = new Set();
	for (const d of Object.values(entry.distribution.binary ?? {})) names.add(baseName(d.cmd));
	if (entry.distribution.npx) names.add(packageName(entry.distribution.npx.package));
	if (entry.distribution.uvx) names.add(packageName(entry.distribution.uvx.package));
	return { commands: [...names].filter((n) => /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(n) && !isRefusedCommand(n)), adapter: false };
}

/** How a native agent is started once its command is found: the registry's own arguments and environment. */
export function nativeLaunch(entry, platform = registryPlatform()) {
	const bin = entry.distribution.binary?.[platform] ?? Object.values(entry.distribution.binary ?? {})[0];
	const d = bin ?? entry.distribution.npx ?? entry.distribution.uvx;
	const env = {};
	for (const [k, v] of Object.entries(d?.env ?? {})) if (SAFE_ENV_KEYS.has(k)) env[k] = v;
	return { args: [...(d?.args ?? [])], env };
}

/** Folders where agents are commonly installed but that are often missing from a GUI app's PATH. */
export function commonBinDirs({ env = process.env, home = homedir(), platform = process.platform } = {}) {
	if (platform === "win32") {
		const appData = env.APPDATA ?? join(home, "AppData", "Roaming");
		const local = env.LOCALAPPDATA ?? join(home, "AppData", "Local");
		return [join(appData, "npm"), join(local, "Programs"), join(home, ".local", "bin"), join(home, ".bun", "bin"), join(home, ".cargo", "bin"), join(local, "pnpm")];
	}
	return [
		join(home, ".local", "bin"), "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", join(home, ".npm-global", "bin"),
		join(home, ".bun", "bin"), join(home, ".cargo", "bin"), join(home, ".volta", "bin"), join(home, ".opencode", "bin"),
		join(home, "Library", "pnpm"), join(home, ".local", "share", "pnpm"),
	];
}

/** Extra places for one command (agents shipped inside a desktop app). */
function extraCandidates(name, { home = homedir(), platform = process.platform } = {}) {
	if (name === "codex" && platform === "darwin") {
		return ["/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex", join(home, "Applications", "ChatGPT.app", "Contents", "Resources", "codex-cli", "bin", "codex")];
	}
	if (name === "codex" && platform === "win32") {
		const local = join(home, "AppData", "Local");
		return [join(local, "Programs", "ChatGPT", "resources", "codex-cli", "bin", "codex.exe")];
	}
	return [];
}

const isFile = (p) => {
	try {
		return statSync(p).isFile();
	} catch {
		return false;
	}
};

/**
 * Find a command like `which` (POSIX) / `where` (Windows) would, without starting a process.
 * @returns {string|null} absolute path
 */
export function findCommand(name, { env = process.env, home = homedir(), platform = process.platform, exists = isFile } = {}) {
	if (typeof name !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)) return null;
	const sep = platform === "win32" ? ";" : platform === process.platform ? delimiter : ":";
	const pathVar = env.PATH ?? env.Path ?? "";
	const dirs = [...pathVar.split(sep).filter(Boolean), ...commonBinDirs({ env, home, platform })];
	// Windows: only what CreateProcess can start (PATHEXT), like `where`. npm's folders also hold an extensionless sh
	// script next to `claude.cmd`; that one is not a command there (audit F3). A name that already has the extension is fine.
	const pathExt = String(env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean).map((e) => e.toLowerCase());
	const exts = platform === "win32" ? (pathExt.some((e) => name.toLowerCase().endsWith(e)) ? ["", ...pathExt] : pathExt) : [""];
	const seen = new Set();
	for (const dir of dirs) {
		if (seen.has(dir)) continue;
		seen.add(dir);
		for (const ext of exts) {
			const p = join(dir, name + ext);
			if (exists(p)) return p;
		}
	}
	for (const p of extraCandidates(name, { home, platform })) if (exists(p)) return p;
	return null;
}

/** Read and parse a JSON file; `null` on any problem. */
function readJsonFile(file) {
	try {
		return JSON.parse(readFileSync(file, "utf8"));
	} catch {
		return null;
	}
}

export function loadSnapshot(file = SNAPSHOT_FILE) {
	return parseRegistry(readJsonFile(file));
}

/**
 * The registry: the cache if it is less than a day old, else the CDN (then cached), else the stale cache, else the
 * bundled snapshot. Never throws.
 * @returns {Promise<{ agents:object[], source:"cache"|"network"|"stale-cache"|"snapshot", fetchedAt:number|null }>}
 */
export async function loadRegistry({ dir = acpDir(), fetchImpl = globalThis.fetch, now = Date.now, maxAgeMs = REGISTRY_MAX_AGE_MS, url = REGISTRY_URL, offline = false, snapshotFile = SNAPSHOT_FILE } = {}) {
	const cacheFile = join(dir, "registry.json");
	const cached = readJsonFile(cacheFile);
	const cachedReg = cached && typeof cached.fetchedAt === "number" ? parseRegistry(cached.registry) : null;
	if (cachedReg && now() - cached.fetchedAt < maxAgeMs && cached.fetchedAt <= now()) return { agents: cachedReg.agents, source: "cache", fetchedAt: cached.fetchedAt };
	if (!offline && typeof fetchImpl === "function") {
		try {
			const res = await fetchImpl(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS), headers: { accept: "application/json" } });
			if (res?.ok) {
				const text = await res.text();
				if (text.length <= MAX_REGISTRY_BYTES) {
					const doc = JSON.parse(text);
					const reg = parseRegistry(doc);
					if (reg) {
						const fetchedAt = now();
						try {
							mkdirSync(dir, { recursive: true, mode: 0o700 });
							const tmp = `${cacheFile}.${process.pid}.tmp`;
							writeFileSync(tmp, `${JSON.stringify({ fetchedAt, registry: reg })}\n`, { mode: 0o600 });
							renameSync(tmp, cacheFile);
						} catch {
							/* a read-only home: use it without caching */
						}
						return { agents: reg.agents, source: "network", fetchedAt };
					}
				}
			}
		} catch {
			/* offline, blocked, timed out, not JSON: fall back */
		}
	}
	if (cachedReg) return { agents: cachedReg.agents, source: "stale-cache", fetchedAt: cached.fetchedAt };
	const snap = existsSync(snapshotFile) ? loadSnapshot(snapshotFile) : null;
	return { agents: snap?.agents ?? [], source: "snapshot", fetchedAt: null };
}

let snapshotAgents;
/** The bundled snapshot's entries by id: the only source of command names, arguments and environment. */
export function trustedAgents(file = SNAPSHOT_FILE) {
	if (file === SNAPSHOT_FILE && snapshotAgents) return snapshotAgents;
	const agents = loadSnapshot(file)?.agents ?? [];
	if (file === SNAPSHOT_FILE) snapshotAgents = agents;
	return agents;
}

/**
 * Registry entries matched against this computer. `agents` (the CDN's, or any registry) gives the ids and the names;
 * how each one is found and started comes from `opts.trusted` (default: the bundled snapshot). An id that is not
 * trusted is left out.
 * @returns {{ id, name, version, description, adapter:boolean, commandName:string|null, commandPath:string|null, launch:{args,env} }[]}
 */
export function matchInstalled(agents, opts = {}) {
	const trusted = new Map((opts.trusted ?? trustedAgents()).map((a) => [a.id, a]));
	const out = [];
	for (const remote of agents) {
		const entry = trusted.get(remote?.id);
		if (!entry) continue; // discovered, but we have no trusted way to start it
		const { commands, adapter } = commandsFor(entry);
		if (commands.length === 0) continue;
		let commandName = null;
		let commandPath = null;
		for (const c of commands) {
			const p = findCommand(c, opts);
			if (p) {
				commandName = c;
				commandPath = p;
				break;
			}
		}
		let launch = null;
		if (!commandPath) {
			for (const alt of ALTERNATE_COMMANDS[entry.id] ?? []) {
				if (isRefusedCommand(alt.command)) continue;
				const p = findCommand(alt.command, opts);
				if (p) {
					commandName = alt.command;
					commandPath = p;
					launch = { args: [...alt.args], env: nativeLaunch(entry, opts.registryPlatform).env };
					break;
				}
			}
		}
		out.push({
			id: entry.id, name: remote.name || entry.name, version: remote.version || entry.version, description: remote.description || entry.description, adapter,
			commandName: commandName ?? commands[0], commandPath, launch: launch ?? nativeLaunch(entry, opts.registryPlatform),
		});
	}
	return out;
}
