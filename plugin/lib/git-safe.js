/**
 * Read-only, inert Git: the protections every Git call of the plugin shares (lib/turn-result.js for the result card,
 * lib/git-read-bundled-provider.js for the phone's Git browser). A repository is user content; nothing in it may
 * run a command or redirect the read:
 *
 *   - the `git` program itself: found on PATH by absolute folders only, never in the repository (Windows looks in
 *     the child's working folder before PATH, so a cloned repo's `git.exe` would otherwise run; audit F4);
 *   - `core.fsmonitor` (a command) and hooks: off for every call;
 *   - clean / process / smudge filters (commands) blanked for the calls that read worktree files, and
 *     `filter.<name>.required` turned off with them, or Git fails outright in a Git LFS repo (audit F3);
 *   - ambient GIT_* variables (GIT_DIR, GIT_WORK_TREE, GIT_CONFIG*, GIT_TRACE*, …) removed;
 *   - no locks, no prompts.
 */
import { accessSync, constants as fsConstants, statSync } from "node:fs";
import { delimiter as posixDelimiter, isAbsolute, join, win32 } from "node:path";

export const NO_HOOKS = process.platform === "win32" ? "NUL" : "/dev/null";

/** The options every Git call gets before its own arguments. */
export const GIT_SAFE_ARGS = Object.freeze(["-c", "core.fsmonitor=false", "-c", `core.hooksPath=${NO_HOOKS}`, "--no-optional-locks"]);

/** `git config --null --name-only --get-regexp` pattern for the filter settings to turn off. */
export const FILTER_CONFIG_RE = String.raw`^filter\..*\.(clean|process|smudge|required)$`;

/** `-c` overrides for the NUL-separated names `git config --name-only` printed for FILTER_CONFIG_RE. */
export function filterOverrides(names) {
	return String(names ?? "")
		.split("\0")
		.filter(Boolean)
		.flatMap((name) => ["-c", /\.required$/i.test(name) ? `${name}=false` : `${name}=`]);
}

const QUIET = { GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never", GIT_CONFIG_COUNT: "0" };
const isGitVar = (k) => /^GIT_/i.test(k);

/** A whole environment for `child_process`: `base` without any GIT_* variable, plus QUIET. */
export function gitEnv(base = process.env) {
	const env = {};
	for (const [k, v] of Object.entries(base)) if (!isGitVar(k)) env[k] = v;
	return { ...env, ...QUIET };
}

/** An overlay for the host's subprocess service (`undefined` removes a variable): every GIT_* of `base` removed. */
export function gitEnvOverlay(base = process.env) {
	const named = ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_CONFIG", "GIT_CONFIG_PARAMETERS", "GIT_TRACE", "GIT_TRACE2", "GIT_TRACE2_EVENT", "GIT_TRACE2_PERF"];
	const overlay = Object.fromEntries([...named, ...Object.keys(base).filter(isGitVar)].map((k) => [k, undefined]));
	return { ...overlay, ...QUIET };
}

const cache = new Map();

/**
 * The absolute path of the `git` program: the first absolute PATH folder that holds it. Relative entries ("", ".",
 * "bin") are skipped, since they resolve against the repository the call runs in. On Windows `.com` comes before
 * `.exe`, as CreateProcess tries them. Null when there is none (the caller then reports Git as unavailable).
 */
export function resolveGit({ env = process.env, platform = process.platform, isFile = defaultIsFile, name = "git" } = {}) {
	const win = platform === "win32";
	const pathValue = (win ? env.Path ?? env.PATH ?? env.path : env.PATH) ?? "";
	const key = `${name}\0${platform}\0${pathValue}`;
	const cached = isFile === defaultIsFile; // injected lookups (tests) never fill the cache
	if (cached && cache.has(key)) return cache.get(key);
	const abs = win ? win32.isAbsolute : isAbsolute;
	const joinFn = win ? win32.join : join;
	let found = null;
	outer: for (const raw of pathValue.split(win ? ";" : posixDelimiter)) {
		const dir = win ? raw.replace(/^"(.*)"$/, "$1") : raw;
		// `\foo` is "absolute" to Node on Windows but relative to the current drive: require a drive or UNC root.
		if (!dir || !abs(dir) || (win && !/^(?:[A-Za-z]:[\\/]|\\\\)/.test(dir))) continue;
		for (const file of win ? [`${name}.com`, `${name}.exe`] : [name]) {
			const candidate = joinFn(dir, file);
			if (isFile(candidate, win)) {
				found = candidate;
				break outer;
			}
		}
	}
	if (cached && found) cache.set(key, found); // a missing git is looked for again next time
	return found;
}

function defaultIsFile(path, win) {
	try {
		if (!statSync(path).isFile()) return false;
		if (!win) accessSync(path, fsConstants.X_OK);
		return true;
	} catch {
		return false;
	}
}
