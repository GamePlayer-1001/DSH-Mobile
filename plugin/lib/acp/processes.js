/**
 * Every agent process the Hub started, by agent, by who started it (a phone, or a computer hosting a team
 * discussion) and by device (T-89, T-90). Switching an agent's "connect" off, its "roundtable" off, or revoking a
 * device ends the matching processes at once (SIGKILL to the process group: well inside the 1 s of T-89), after
 * each one's `onEnd(reason)` has answered its pending approvals with `cancelled`.
 */
export class ProcessTable {
	constructor() {
		this.entries = new Set();
	}

	/**
	 * @param {import("./client.js").AcpClient} client
	 * @param {{ agentId:string, origin:"phone"|"computer"|"team"|"health", deviceId?:string|null, onEnd?:(reason:string)=>void }} meta
	 */
	add(client, meta) {
		const entry = { client, ...meta };
		this.entries.add(entry);
		client.once?.("exit", () => this.entries.delete(entry));
		return entry;
	}

	list(filter = () => true) {
		return [...this.entries].filter(filter);
	}

	#end(entries, reason) {
		for (const e of entries) {
			this.entries.delete(e);
			try {
				e.onEnd?.(reason);
			} catch {
				/* a listener must not keep a process alive */
			}
			e.client.kill();
		}
		return entries.length;
	}

	/** End an agent's processes; `origin` limits it to those a phone or a computer started. */
	endAgent(agentId, { origin, reason = "switched-off" } = {}) {
		return this.#end(this.list((e) => e.agentId === agentId && (origin === undefined || e.origin === origin)), reason);
	}

	endOrigin(origin, reason = "switched-off") {
		return this.#end(this.list((e) => e.origin === origin), reason);
	}

	endDevice(deviceId, reason = "device-revoked") {
		return this.#end(this.list((e) => deviceId && e.deviceId === deviceId), reason);
	}

	endAll(reason = "hub-stopped") {
		return this.#end(this.list(), reason);
	}
}
