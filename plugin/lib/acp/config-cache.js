/**
 * The modes and models each agent offered in its last session (ACP `configOptions`), so the phone can show
 * them before a session exists (2026-11-30): ACP reports them only with a session. Names and choices only,
 * bounded, in `<dir>/config-options.json` (0600); never anything from a conversation.
 */
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AGENT_ID } from "./switches.js";

const MAX_AGENTS = 64;
const MAX_OPTIONS = 16;
const MAX_CHOICES = 64;
const str = (v, n = 120) => (typeof v === "string" ? v.slice(0, n) : undefined);

function shape(list) {
	if (!Array.isArray(list)) return undefined;
	const out = [];
	for (const o of list.slice(0, MAX_OPTIONS)) {
		if (typeof o?.id !== "string" || !o.id || !Array.isArray(o.options)) continue;
		// Grouped choices (`{group, name, options: [...]}`) are flattened, as the app reads them.
		const choices = o.options.flatMap((c) => (Array.isArray(c?.options) ? c.options : [c])).slice(0, MAX_CHOICES)
			.filter((c) => typeof c?.value === "string")
			.map((c) => ({ value: str(c.value), name: str(c.name) ?? str(c.value) }));
		out.push({
			id: str(o.id, 80), name: str(o.name) ?? str(o.id, 80),
			...(str(o.category, 40) ? { category: str(o.category, 40) } : {}),
			...(str(o.type, 40) ? { type: str(o.type, 40) } : {}),
			...(str(o.currentValue) !== undefined ? { currentValue: str(o.currentValue) } : {}),
			options: choices,
		});
	}
	return out.length ? out : undefined;
}

export class ConfigOptionsCache {
	constructor({ dir }) {
		this.file = join(dir, "config-options.json");
		this.dir = dir;
		this.map = new Map();
		try {
			const raw = JSON.parse(readFileSync(this.file, "utf8"));
			for (const [id, list] of Object.entries(raw?.agents ?? {})) {
				const v = AGENT_ID.test(id) ? shape(list) : undefined;
				if (v) this.map.set(id, v);
			}
		} catch {
			/* none yet, or unreadable: start empty */
		}
	}

	get(agentId) {
		return this.map.get(agentId);
	}

	/** Remembers [list] for [agentId]; a missing or empty list keeps what was known. */
	set(agentId, list) {
		const v = AGENT_ID.test(String(agentId ?? "")) ? shape(list) : undefined;
		if (!v || JSON.stringify(this.map.get(agentId)) === JSON.stringify(v)) return;
		this.map.delete(agentId);
		this.map.set(agentId, v);
		while (this.map.size > MAX_AGENTS) this.map.delete(this.map.keys().next().value);
		const tmp = `${this.file}.${process.pid}.tmp`;
		try {
			mkdirSync(this.dir, { recursive: true, mode: 0o700 });
			writeFileSync(tmp, JSON.stringify({ v: 1, agents: Object.fromEntries(this.map) }), { mode: 0o600 });
			renameSync(tmp, this.file);
			try {
				chmodSync(this.file, 0o600);
			} catch {
				/* Windows */
			}
		} catch {
			rmSync(tmp, { force: true }); // the copy in memory still works
		}
	}
}
