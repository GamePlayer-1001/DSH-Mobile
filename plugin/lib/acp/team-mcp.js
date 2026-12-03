/**
 * The `dsh-team` MCP server (T-93), started by an agent over stdio because the Hub listed it in `mcpServers`.
 * It only forwards: `tools/list` and `tools/call` go over loopback TCP to the plugin (lib/acp/team.js) with the
 * session's token (in the private file `DSH_TEAM_TOKEN_FILE` names), which decides everything. The plugin answers the
 * token only while this process is inside the agent's process tree (T-123): it must stay a descendant of the agent. It exits when the agent closes its stdin, and when
 * the plugin goes away.
 */
import { readFileSync } from "node:fs";
import { connect } from "node:net";

const port = Number(process.env.DSH_TEAM_PORT);
let token = "";
try {
	token = readFileSync(process.env.DSH_TEAM_TOKEN_FILE, "utf8");
} catch {
	/* no session: every call is refused */
}
const out = (m) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...m })}\n`);

const MAX_LINE = 200 * 1024;
let sock = null;
let seq = 0;
const waiting = new Map();
let rest = "";
function bridge(method, params) {
	if (!sock) {
		sock = connect(port, "127.0.0.1");
		sock.setEncoding("utf8");
		sock.on("data", (d) => {
			rest += d;
			let i;
			while ((i = rest.indexOf("\n")) >= 0) {
				const m = JSON.parse(rest.slice(0, i));
				rest = rest.slice(i + 1);
				waiting.get(m.id)?.(m);
				waiting.delete(m.id);
			}
		});
		const gone = () => {
			for (const fn of waiting.values()) fn({ error: "the computer's DSH Mobile is not running" });
			waiting.clear();
			process.exit(0);
		};
		sock.on("error", gone);
		sock.on("close", gone);
	}
	const id = ++seq;
	const line = `${JSON.stringify({ id, token, method, params })}\n`;
	// The plugin drops a connection that sends more than 256 KiB: refuse here, keep the tools.
	if (line.length > MAX_LINE) return Promise.resolve({ error: "too large: send a shorter task and name the files instead" });
	return new Promise((resolve) => {
		waiting.set(id, resolve);
		sock.write(line);
	});
}

async function answer(m) {
	if (m.method === "initialize") {
		const r = await bridge("hint", {});
		return { protocolVersion: m.params?.protocolVersion ?? "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "dsh-team", version: "1" }, ...(r.result ? { instructions: r.result } : {}) };
	}
	if (m.method === "tools/list") {
		const r = await bridge("tools", {});
		return { tools: r.result ?? [] };
	}
	if (m.method === "tools/call") {
		const r = await bridge(String(m.params?.name ?? ""), m.params?.arguments ?? {});
		return r.error ? { content: [{ type: "text", text: r.error }], isError: true } : r.result;
	}
	if (m.method === "ping") return {};
	throw Object.assign(new Error("Method not found"), { code: -32601 });
}

let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (d) => {
	buf += d;
	let i;
	while ((i = buf.indexOf("\n")) >= 0) {
		const line = buf.slice(0, i).trim();
		buf = buf.slice(i + 1);
		if (!line) continue;
		let m;
		try {
			m = JSON.parse(line);
		} catch {
			continue;
		}
		if (m.id === undefined || m.id === null || typeof m.method !== "string") continue; // notifications
		answer(m).then((result) => out({ id: m.id, result }), (e) => out({ id: m.id, error: { code: e.code ?? -32603, message: String(e.message) } }));
	}
});
process.stdin.on("end", () => process.exit(0));
