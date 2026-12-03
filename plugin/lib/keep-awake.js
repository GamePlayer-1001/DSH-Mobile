/**
 * Keep the computer awake while a task runs (T-106, plan §5.18).
 *
 * While any session (DSH's own or an Agent Hub one) or background job is running, and for five minutes after the last one stops, the plugin asks the
 * operating system not to put the computer to sleep. The display may still sleep.
 *
 *   macOS    `caffeinate -i -w <pid>`
 *   Windows  a PowerShell child that calls SetThreadExecutionState(ES_CONTINUOUS | ES_SYSTEM_REQUIRED)
 *            and then waits for the plugin's process to end
 *   Linux    `systemd-inhibit --what=sleep:idle --mode=block` around a loop that ends with the plugin
 *
 * Every hold is a child process tied to the plugin's PID: stopping the plugin kills it, and after a
 * crash it ends by itself, so a hold never outlives the plugin. The system may still sleep when the
 * user asks it to, when a laptop lid closes, or when a battery policy overrides the request.
 *
 * The switch is on by default. The config (`keepAwake.enabled`) sets this computer's default; the
 * user's own choice (from the phone, kept in `<state dir>/keep-awake.json`) wins over it. While it
 * is off nothing is started at all.
 */
import { spawn as nodeSpawn } from "node:child_process";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join, win32 } from "node:path";
import { jobsCallerFor } from "./host-compat.js";

export const GRACE_MS = 5 * 60_000;
/** How often to look at the sessions again (agent events call `update()` too). */
export const TICK_MS = 15_000;
/** After the system refused, wait this long before asking again. */
export const RETRY_MS = 5 * 60_000;
/** What the Windows and Linux children print once the system accepted the hold. */
const HELD_MARK = "held";

/** The PowerShell program for Windows. Exit code 3: the system refused. */
export function windowsScript(pid) {
	return [
		"$ErrorActionPreference = 'Stop'",
		`$api = Add-Type -Name Power -Namespace DshMobile -PassThru -MemberDefinition '[DllImport("kernel32.dll")] public static extern uint SetThreadExecutionState(uint flags);'`,
		// 2147483649 = 0x80000001 = ES_CONTINUOUS | ES_SYSTEM_REQUIRED (no ES_DISPLAY_REQUIRED: the screen may sleep).
		"if ($api::SetThreadExecutionState([uint32]2147483649) -eq 0) { exit 3 }",
		`[Console]::Out.WriteLine('${HELD_MARK}')`,
		// The state belongs to this thread: it is released when this process ends, for whatever reason.
		`Wait-Process -Id ${pid}`,
	].join("\n");
}

/** Windows' own PowerShell by full path, so a `powershell.exe` found earlier on the search path is not run. */
function powershellPath(env) {
	return env.SystemRoot ? win32.join(env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe") : "powershell.exe";
}

/**
 * The child process that holds the computer awake on `platform`, or null where we can't.
 * `heldOn`: "spawn" = holding as soon as it started; "mark" = holding once it prints HELD_MARK.
 */
export function holdCommand(platform, pid, env = process.env) {
	if (!Number.isInteger(pid) || pid <= 0) throw new Error("pid must be a positive integer");
	if (platform === "darwin") {
		return { command: "/usr/bin/caffeinate", args: ["-i", "-w", String(pid)], heldOn: "spawn" };
	}
	if (platform === "win32") {
		const encoded = Buffer.from(windowsScript(pid), "utf16le").toString("base64");
		return { command: powershellPath(env), args: ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded], heldOn: "mark" };
	}
	if (platform === "linux") {
		// systemd-inhibit runs the command only after it got the lock, so the mark means "held".
		const wait = `echo ${HELD_MARK}; while kill -0 ${pid} 2>/dev/null; do sleep 5; done`;
		return {
			command: "systemd-inhibit",
			args: ["--what=sleep:idle", "--who=DSH Mobile", "--why=A task is running", "--mode=block", "sh", "-c", wait],
			heldOn: "mark",
			group: true, // its own process group, so releasing also ends the loop
		};
	}
	return null;
}

/**
 * Is any live agent's background job still running (or stopping)? A job outlives its turn: the agent
 * reports `idle` as soon as no turn is being driven (dsh-agent `AgentStatus`), while `ctx.jobs` goes on.
 */
export function jobsRunning(ctx) {
	const jobs = ctx.get("jobs");
	if (!jobs) return false;
	return (ctx.get("agents")?.list?.() ?? []).some((agent) =>
		(jobs.list(jobsCallerFor(jobs, agent)) ?? []).some((job) => job?.status === "running" || job?.status === "stopping"));
}

/**
 * Is a turn of an Agent Hub session (a Codex / Claude / … session over ACP, lib/acp/hub.js) running? `hub` is the
 * plugin's agent hub; its `sessions` map is absent while the hub is off. (Audit F8: such turns kept nothing awake.)
 */
export function hubTurnsRunning(hub) {
	// A team discussion drives its own short-lived agents, which are not in the session map.
	if (hub?.discussionBusy?.() === true) return true;
	const sessions = hub?.sessions;
	if (!sessions || typeof sessions.values !== "function") return false;
	for (const s of sessions.values()) if (s?.turnRunning === true) return true;
	return false;
}

/**
 * @param {object} options
 * @param {() => boolean} options.isRunning is any session or background job running right now
 * @param {string} [options.dir] state directory for the user's choice (absent: not saved)
 * @param {boolean} [options.configEnabled] `keepAwake.enabled` from the plugin config
 * @param {{warn?: Function, info?: Function}} [options.logger]
 * Everything else is injected by tests: platform, pid, spawn, killGroup, now, tickMs, graceMs, retryMs.
 */
export function createKeepAwake({
	isRunning,
	dir,
	configEnabled,
	logger,
	platform = process.platform,
	pid = process.pid,
	spawn = nodeSpawn,
	killGroup = (childPid) => process.kill(-childPid, "SIGTERM"),
	now = () => Date.now(),
	tickMs = TICK_MS,
	graceMs = GRACE_MS,
	retryMs = RETRY_MS,
} = {}) {
	const spec = holdCommand(platform, pid);
	const file = dir ? join(dir, "keep-awake.json") : null;
	let choice; // undefined = not read yet, null = the user never chose
	/** The current child and whether the system accepted its hold. */
	let hold = null;
	/** Why the system refused the last request: "unavailable" (no such tool) or "refused". */
	let refusal = null;
	let refusedAt = 0;
	let wasRunning = false;
	/** When a session was last seen running; null = none since the start (or since it was switched off). */
	let lastRunningAt = null;
	let stopped = false;

	function storedChoice() {
		if (choice !== undefined) return choice;
		choice = null;
		if (file) {
			try {
				const raw = JSON.parse(readFileSync(file, "utf8"));
				if (typeof raw?.enabled === "boolean") choice = raw.enabled;
			} catch {
				// no file or unreadable: the default applies
			}
		}
		return choice;
	}
	const enabled = () => storedChoice() ?? configEnabled ?? true;

	function release() {
		const current = hold;
		if (!current) return;
		hold = null;
		try {
			if (spec.group && current.child.pid) killGroup(current.child.pid);
			else current.child.kill();
		} catch {
			try { current.child.kill(); } catch { /* already gone */ }
		}
	}

	function refuse(reason, detail) {
		hold = null;
		if (refusal !== reason) logger?.warn?.(`mobile-remote: the computer can't be kept awake while tasks run (${detail}) / 无法在任务运行时阻止电脑休眠`);
		refusal = reason;
		refusedAt = now();
	}

	function acquire() {
		let child;
		try {
			child = spawn(spec.command, spec.args, {
				stdio: ["ignore", spec.heldOn === "mark" ? "pipe" : "ignore", "ignore"],
				detached: Boolean(spec.group),
				windowsHide: true,
			});
		} catch (err) {
			refuse(err?.code === "ENOENT" ? "unavailable" : "refused", err?.code ?? "spawn failed");
			return;
		}
		const current = { child, held: false };
		hold = current;
		const accepted = () => {
			if (hold !== current) return;
			current.held = true;
			refusal = null;
		};
		child.on("error", (err) => {
			if (hold !== current) return;
			refuse(err?.code === "ENOENT" ? "unavailable" : "refused", err?.code ?? "spawn failed");
		});
		child.on("exit", (code, signal) => {
			if (hold !== current) return; // we released it ourselves
			// Held, then ended by a signal or cleanly (someone else stopped it): ask again at the next look.
			if (current.held && (signal || code === 0)) hold = null;
			else refuse("refused", `${spec.command} exited with ${signal ?? code}`);
		});
		if (spec.heldOn === "spawn") child.on("spawn", accepted);
		else {
			let out = "";
			child.stdout?.on("data", (chunk) => {
				if (out.length < 256) out += chunk;
				if (out.includes(HELD_MARK)) accepted();
			});
			child.stdout?.unref?.();
		}
		child.unref?.(); // the hold must never keep the plugin's process alive
	}

	/** Look at the sessions and take or drop the hold. Safe to call at any time. */
	function update() {
		if (stopped) return;
		if (!enabled()) {
			release();
			wasRunning = false;
			lastRunningAt = null;
			refusal = null;
			return;
		}
		let running = false;
		try {
			running = Boolean(isRunning());
		} catch {
			// the host can't say: treat it as idle, the grace period still applies
		}
		const t = now();
		// Also stamped when a run has just ended, so the grace period starts at the end, not at the last look.
		if (running || wasRunning) lastRunningAt = t;
		const startedNow = running && !wasRunning;
		wasRunning = running;
		const wanted = running || (lastRunningAt !== null && t - lastRunningAt < graceMs);
		if (!wanted) {
			release();
			return;
		}
		if (hold || !spec) return;
		// After a refusal: try again when a new run starts, or after a while.
		if (refusal && !startedNow && t - refusedAt < retryMs) return;
		acquire();
	}

	const timer = setInterval(update, tickMs);
	timer.unref?.();

	return {
		update,
		/** What `/bootstrap` and `/keep-awake` report. */
		status: () => ({
			version: 1,
			enabled: enabled(),
			supported: Boolean(spec),
			held: Boolean(hold?.held),
			refused: refusal !== null,
			...(refusal ? { reason: refusal } : {}),
		}),
		/** The user's switch. Saved, then applied at once. */
		setEnabled(value) {
			if (typeof value !== "boolean") throw new Error("enabled must be true or false");
			if (file) {
				mkdirSync(dir, { recursive: true });
				writeFileSync(`${file}.tmp`, JSON.stringify({ v: 1, enabled: value }), "utf8");
				renameSync(`${file}.tmp`, file);
			}
			choice = value;
			refusal = null;
			update();
		},
		/** Plugin unload: end the hold and stop looking. */
		stop() {
			stopped = true;
			clearInterval(timer);
			release();
		},
	};
}
