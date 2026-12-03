/**
 * Which local process is on the other end of a loopback TCP connection, and is it inside a given process tree (T-123).
 *
 * The `dsh-team` bridge (lib/acp/team.js) uses this so that a session's token works only from the agent process the
 * plugin started and its descendants (the MCP server the agent launched), not from any other process of the same user
 * that read the token file. The operating system answers, not the caller: nothing the client sends is trusted.
 *
 *   macOS    `lsof` for the socket's owner, `ps` for the parent of each process
 *   Linux    /proc/net/tcp for the socket's inode, /proc/<pid>/fd for its owner, /proc/<pid>/stat for the parent
 *   Windows  PowerShell `Get-NetTCPConnection` and `Win32_Process`
 *
 * Anything that cannot be answered counts as "not inside" (fail closed).
 */
import { execFile } from "node:child_process";
import { readdirSync, readFileSync, readlinkSync } from "node:fs";

const run = (cmd, args) =>
	new Promise((resolve) => {
		execFile(cmd, args, { timeout: 10_000, maxBuffer: 8 * 1024 * 1024, windowsHide: true }, (err, out) => resolve(err ? null : String(out)));
	});

const hexPort = (p) => p.toString(16).toUpperCase().padStart(4, "0");

/** The pid that owns the client end `127.0.0.1:clientPort -> 127.0.0.1:serverPort`, or null. */
export async function loopbackPeerPid(clientPort, serverPort, platform = process.platform) {
	if (platform === "darwin" || platform === "freebsd" || platform === "openbsd") {
		const out = await run("lsof", ["-nP", `-iTCP@127.0.0.1:${clientPort}`, "-sTCP:ESTABLISHED", "-Fpn"]);
		if (!out) return null;
		let pid = null;
		for (const line of out.split("\n")) {
			if (line[0] === "p") pid = Number(line.slice(1));
			else if (line[0] === "n" && line.slice(1) === `127.0.0.1:${clientPort}->127.0.0.1:${serverPort}`) return pid;
		}
		return null;
	}
	if (platform === "linux") {
		let inode = null;
		try {
			const want = `0100007F:${hexPort(clientPort)} 0100007F:${hexPort(serverPort)} 01`; // 01 = ESTABLISHED
			for (const line of readFileSync("/proc/net/tcp", "utf8").split("\n").slice(1)) {
				const f = line.trim().split(/\s+/);
				if (`${f[1]} ${f[2]} ${f[3]}` === want) inode = f[9];
			}
		} catch {
			return null;
		}
		if (!inode || inode === "0") return null;
		const link = `socket:[${inode}]`;
		for (const name of readdirSync("/proc")) {
			if (!/^\d+$/.test(name)) continue;
			let fds;
			try {
				fds = readdirSync(`/proc/${name}/fd`);
			} catch {
				continue; // gone, or another user's
			}
			for (const fd of fds) {
				try {
					if (readlinkSync(`/proc/${name}/fd/${fd}`) === link) return Number(name);
				} catch {
					/* closed meanwhile */
				}
			}
		}
		return null;
	}
	if (platform === "win32") {
		const out = await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
			`(Get-NetTCPConnection -LocalAddress 127.0.0.1 -LocalPort ${clientPort} -RemotePort ${serverPort} -State Established -ErrorAction SilentlyContinue | Select-Object -First 1).OwningProcess`]);
		const pid = Number(out?.trim());
		return Number.isInteger(pid) && pid > 0 ? pid : null;
	}
	return null;
}

/** pid -> parent pid for every process this user can see, or null. */
async function parentMap(platform = process.platform) {
	const map = new Map();
	if (platform === "linux") {
		try {
			for (const name of readdirSync("/proc")) {
				if (!/^\d+$/.test(name)) continue;
				try {
					const stat = readFileSync(`/proc/${name}/stat`, "utf8");
					const ppid = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]); // the name may hold spaces and ")"
					map.set(Number(name), ppid);
				} catch {
					/* gone */
				}
			}
			return map;
		} catch {
			return null;
		}
	}
	const out = platform === "win32"
		? await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", "Get-CimInstance Win32_Process | ForEach-Object { \"$($_.ProcessId) $($_.ParentProcessId)\" }"])
		: await run("ps", ["-A", "-o", "pid=,ppid="]);
	if (!out) return null;
	for (const line of out.split("\n")) {
		const [pid, ppid] = line.trim().split(/\s+/).map(Number);
		if (Number.isInteger(pid) && Number.isInteger(ppid)) map.set(pid, ppid);
	}
	return map;
}

/** Is `pid` the process `rootPid` or one of its descendants? */
export async function isInTree(pid, rootPid, platform = process.platform) {
	if (!Number.isInteger(pid) || !Number.isInteger(rootPid) || pid <= 0 || rootPid <= 0) return false;
	if (pid === rootPid) return true;
	const parents = await parentMap(platform);
	if (!parents) return false;
	const seen = new Set();
	for (let p = parents.get(pid); p !== undefined && p > 0 && !seen.has(p); p = parents.get(p)) {
		if (p === rootPid) return true;
		seen.add(p);
	}
	return false;
}

/** Does the client end of this accepted loopback socket belong to the tree under `rootPid`? */
export async function socketFromTree(sock, rootPid) {
	const pid = await loopbackPeerPid(sock.remotePort, sock.localPort);
	return pid !== null && (await isInTree(pid, rootPid));
}
