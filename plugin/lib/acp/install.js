/**
 * On-demand install of the Claude and Codex ACP adapters (T-88, plan §5.13, D22).
 *
 * The adapters are small npm packages (Apache-2.0) that speak ACP and drive the agent the user already has. They are
 * never in our tarball: the first time the user enables one, it is installed into `~/.dsh/acp/<name>@<version>/` with
 * exactly `npm ci --omit=optional --ignore-scripts` (plus `--registry <mirror>` when one is set) against a lockfile that
 * ships with us (`locks/<name>@<version>.package-lock.json`): the adapter AND every transitive dependency are pinned
 * by version and integrity hash, so a new release of a sub-dependency can never change what we install (T-88).
 * Regenerate a lock only together with a version bump, after test/acp/ has passed: see `locks/README.md`. `--omit=optional` drops the 370–390 MB agent binaries the adapters would otherwise bring (findings §10.1:
 * Claude 74 MB, Codex 17 MB without them); `--ignore-scripts` runs no install script. The adapter is then pointed at
 * the user's own agent: `CLAUDE_CODE_EXECUTABLE` / `CODEX_PATH` (findings §10.2: every step matched the bundled run).
 *
 * Versions are pinned here and only change after test/acp/ has passed against the new ones (proposal §3.1 rule 8).
 * The install goes to a scratch folder first and is renamed into place when complete, so a half-finished install is
 * never taken for a working one. Errors come back as a short reason code the app turns into plain words.
 */
import { spawn } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnPlan } from "./client.js";
import { acpDir, findCommand } from "./registry.js";

/** Pinned adapters, by registry id. `approxMb` is what findings §10.1 measured for an `--omit=optional` install. */
export const ADAPTERS = Object.freeze({
	"claude-acp": Object.freeze({ name: "claude-agent-acp", package: "@agentclientprotocol/claude-agent-acp", version: "0.113.0", envVar: "CLAUDE_CODE_EXECUTABLE", approxMb: 74 }),
	"codex-acp": Object.freeze({ name: "codex-acp", package: "@agentclientprotocol/codex-acp", version: "2.12.1", envVar: "CODEX_PATH", approxMb: 17 }),
});

/** The lockfile that pins one adapter's whole dependency tree. */
export const lockFile = (id) => {
	const a = ADAPTERS[id];
	return a ? join(dirname(fileURLToPath(import.meta.url)), "locks", `${a.name}@${a.version}.package-lock.json`) : null;
};

/** The package.json written beside the lockfile; `npm ci` refuses an install whose package.json and lock disagree. */
export const scratchPackageJson = (id) => {
	const a = ADAPTERS[id];
	return `${JSON.stringify({ name: "dsh-acp-adapter", private: true, dependencies: { [a.package]: a.version } })}\n`;
};

const COMPLETE_MARK = ".dsh-complete";
const INSTALL_TIMEOUT_MS = 15 * 60_000;

export const adapterDir = (id, dir = acpDir()) => {
	const a = ADAPTERS[id];
	return a ? join(dir, `${a.name}@${a.version}`) : null;
};

/** The adapter's runnable file (its package.json `bin`), or null when it is not (completely) installed. */
export function adapterEntry(id, dir = acpDir()) {
	const a = ADAPTERS[id];
	const base = adapterDir(id, dir);
	if (!a || !base || !existsSync(join(base, COMPLETE_MARK))) return null;
	try {
		const pkg = JSON.parse(readFileSync(join(base, "node_modules", ...a.package.split("/"), "package.json"), "utf8"));
		if (pkg.version !== a.version) return null;
		const bin = typeof pkg.bin === "string" ? pkg.bin : pkg.bin?.[a.name] ?? Object.values(pkg.bin ?? {})[0];
		if (typeof bin !== "string") return null;
		const file = join(base, "node_modules", ...a.package.split("/"), bin);
		return existsSync(file) ? file : null;
	} catch {
		return null;
	}
}

/** Validate an npm mirror setting: an http(s) URL, else ignored. */
export function mirrorUrl(value) {
	if (typeof value !== "string" || value.trim() === "") return null;
	try {
		const u = new URL(value.trim());
		return u.protocol === "https:" || u.protocol === "http:" ? u.toString() : null;
	} catch {
		return null;
	}
}

/** The exact npm arguments (tested: nothing else may be added). */
export function npmInstallArgs(id, { mirror } = {}) {
	const a = ADAPTERS[id];
	if (!a) throw new Error(`no adapter for ${id}`);
	const args = ["ci", "--omit=optional", "--ignore-scripts"];
	const m = mirrorUrl(mirror);
	if (m) args.push("--registry", m);
	return args;
}

/** npm next to the Node that runs us first (GUI apps often lack PATH), then PATH. */
function findNpm({ env = process.env, platform = process.platform } = {}) {
	const name = platform === "win32" ? "npm.cmd" : "npm";
	const sibling = join(dirname(process.execPath), name);
	if (existsSync(sibling)) return sibling;
	return findCommand("npm", { env, platform });
}

/** Map npm's output to a reason the app can explain in plain words. */
export function installFailureReason(text, code) {
	const t = String(text ?? "");
	if (code === "ENOENT" || code === "npm-missing") return "npm-missing";
	if (code === "timeout") return "timeout";
	if (/ENOSPC|no space left/i.test(t)) return "disk-full";
	if (/EACCES|EPERM|permission denied/i.test(t)) return "permission";
	if (/ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ETIMEDOUT|network|socket hang up|getaddrinfo/i.test(t)) return "network";
	if (/E404|404 Not Found/i.test(t)) return "not-found";
	if (/E40[13]|E5\d\d|registry/i.test(t)) return "registry";
	return "failed";
}

const dirBytes = (dir) => {
	let n = 0;
	const stack = [dir];
	while (stack.length) {
		const d = stack.pop();
		let names;
		try {
			names = readdirSync(d, { withFileTypes: true });
		} catch {
			continue;
		}
		for (const e of names) {
			const p = join(d, e.name);
			if (e.isDirectory()) stack.push(p);
			else {
				try {
					n += statSync(p).size;
				} catch {
					/* gone */
				}
			}
		}
	}
	return n;
};

const running = new Map(); // adapter dir -> Promise

/** End npm and what it started: on Windows npm.cmd runs under cmd.exe, which a plain kill would leave behind. */
function killTree(child) {
	try {
		if (process.platform === "win32" && child.pid) spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" }).on("error", () => {});
		child.kill("SIGKILL");
	} catch {
		/* gone */
	}
}

/**
 * Install one adapter. `onProgress({ phase, bytes?, elapsedMs })`: phase is "start" | "download" | "verify" | "done" | "failed".
 * Resolves `{ ok:true, entry }` or `{ ok:false, reason }`; never throws. A second call while one runs joins it.
 */
export function installAdapter(id, { dir = acpDir(), mirror, onProgress = () => {}, spawnImpl = spawn, npm = findNpm(), env = process.env, timeoutMs = INSTALL_TIMEOUT_MS, progressEveryMs = 1500, platform = process.platform, signal } = {}) {
	const a = ADAPTERS[id];
	if (!a) return Promise.resolve({ ok: false, reason: "no-adapter" });
	const existing = adapterEntry(id, dir);
	if (existing) {
		onProgress({ phase: "done", elapsedMs: 0 });
		return Promise.resolve({ ok: true, entry: existing, already: true });
	}
	const final = adapterDir(id, dir);
	if (running.has(final)) return running.get(final);
	const job = (async () => {
		const started = Date.now();
		const elapsed = () => Date.now() - started;
		if (!npm) {
			onProgress({ phase: "failed", reason: "npm-missing", elapsedMs: 0 });
			return { ok: false, reason: "npm-missing" };
		}
		// npm.cmd on Windows runs through cmd.exe: a quoted path, and nothing in the arguments cmd.exe would read (audit F4).
		let plan;
		try {
			plan = spawnPlan(npm, npmInstallArgs(id, { mirror }), platform);
		} catch {
			onProgress({ phase: "failed", reason: "unsafe-args", elapsedMs: 0 });
			return { ok: false, reason: "unsafe-args" };
		}
		const scratch = `${final}.partial-${process.pid}-${Date.now().toString(36)}`;
		try {
			mkdirSync(scratch, { recursive: true, mode: 0o700 });
			writeFileSync(join(scratch, "package.json"), scratchPackageJson(id));
			copyFileSync(lockFile(id), join(scratch, "package-lock.json"));
		} catch (err) {
			const reason = installFailureReason(err?.message, err?.code);
			onProgress({ phase: "failed", reason, elapsedMs: elapsed() });
			return { ok: false, reason };
		}
		onProgress({ phase: "start", elapsedMs: 0, approxMb: a.approxMb });
		const result = await new Promise((resolve) => {
			let tail = "";
			const child = spawnImpl(plan.command, plan.args, {
				cwd: scratch,
				env: { ...env, npm_config_fund: "false", npm_config_audit: "false", npm_config_update_notifier: "false" },
				stdio: ["ignore", "pipe", "pipe"],
				windowsHide: true,
				shell: plan.shell,
			});
			const keep = (d) => {
				tail = (tail + d).slice(-4000);
			};
			child.stdout?.on("data", keep);
			child.stderr?.on("data", keep);
			const tick = setInterval(() => onProgress({ phase: "download", bytes: dirBytes(join(scratch, "node_modules")), elapsedMs: elapsed() }), progressEveryMs);
			tick.unref?.();
			const killer = setTimeout(() => {
				tail += "\ntimeout";
				killTree(child);
			}, timeoutMs);
			killer.unref?.();
			let settled = false;
			const done = (v) => {
				if (settled) return;
				settled = true;
				clearInterval(tick);
				clearTimeout(killer);
				resolve(v);
			};
			// The plugin stops (hub disposed): npm must not run on for up to 15 minutes without us.
			const onAbort = () => {
				tail += "\ncancelled";
				killTree(child);
				done({ code: "cancelled", tail });
			};
			if (signal?.aborted) onAbort();
			else signal?.addEventListener("abort", onAbort, { once: true });
			child.on("exit", () => signal?.removeEventListener("abort", onAbort));
			child.on("error", (e) => done({ code: e.code ?? "spawn-failed", tail }));
			child.on("exit", (code) => done({ code, tail }));
		});
		if (result.code !== 0) {
			rmSync(scratch, { recursive: true, force: true });
			const reason = result.code === "cancelled" ? "cancelled" : installFailureReason(result.tail, /\ntimeout$/.test(result.tail) ? "timeout" : result.code);
			onProgress({ phase: "failed", reason, elapsedMs: elapsed() });
			return { ok: false, reason };
		}
		onProgress({ phase: "verify", elapsedMs: elapsed() });
		try {
			writeFileSync(join(scratch, COMPLETE_MARK), `${a.package}@${a.version}\n`);
			rmSync(final, { recursive: true, force: true });
			renameSync(scratch, final);
		} catch (err) {
			rmSync(scratch, { recursive: true, force: true });
			const reason = installFailureReason(err?.message, err?.code);
			onProgress({ phase: "failed", reason, elapsedMs: elapsed() });
			return { ok: false, reason };
		}
		const entry = adapterEntry(id, dir);
		if (!entry) {
			onProgress({ phase: "failed", reason: "incomplete", elapsedMs: elapsed() });
			return { ok: false, reason: "incomplete" };
		}
		onProgress({ phase: "done", bytes: dirBytes(join(final, "node_modules")), elapsedMs: elapsed() });
		return { ok: true, entry };
	})().finally(() => running.delete(final));
	running.set(final, job);
	return job;
}
