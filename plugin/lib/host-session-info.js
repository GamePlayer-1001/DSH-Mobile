/**
 * What the phone's session panel shows about one conversation, and renaming it.
 *
 * Only what DSH itself records is reported; a figure the host cannot give is left out, never estimated:
 *   - `stats`: the host's `sessionStats` projection (turns, steps, model time, tool time, decode time and tokens),
 *     the same whole-log fold the desktop shows. Live sessions read it from `sessionProjections`; dormant ones
 *     from `sessionQuery.observeSession`, which does not activate them.
 *   - `files`: the host's `workspaceChanges` summaries, one per turn that changed files. DSH keeps them in memory
 *     until the session is disposed, so after a restart earlier turns have none (`filesPartial`), and a dormant
 *     session has no list at all.
 *   - `canRename`: the host mounts its `sessionTitle` service.
 *
 * Routes (under /api):
 *   GET  /session-info?sessionId=<id>
 *     → { ok, sessionId, canRename, stats?, files?: [{ path, added, removed, binary? }], filesMore?, filesPartial? }
 *   POST /session-rename { sessionId, title }  → { ok, title }
 *     Through the host's own `session/rename` call (it wakes a dormant session; a user title stops auto-titling).
 *     400 bad-request / session/title-invalid, 404 session-not-found, 503 rename-unavailable.
 */
import { sendError, sendJson } from "./http-util.js";
import { isEndpointUnavailable, rpcError } from "./rpc-adapter.js";

export const MAX_TITLE_CHARS = 200;
export const MAX_FILES = 200;
export const OBSERVE_TIMEOUT_MS = 8000;

const STAT_KEYS = ["turns", "steps", "llmMs", "toolMs", "decodeMs", "decodeTokens"];

/** The projection's figures, or null when it is absent or not the shape known here. */
export function statsOf(value) {
	if (typeof value !== "object" || value === null) return null;
	if (!STAT_KEYS.every((k) => Number.isFinite(value[k]) && value[k] >= 0)) return null;
	return Object.fromEntries(STAT_KEYS.map((k) => [k, Math.round(value[k])]));
}

/**
 * The files the turns in `events` changed, summed per path. `summaryOf(seq)` is the host's summary of one
 * `workspace/changes` event. Null: there were changes and the host has no summary for any of them.
 */
export function changedFilesOf(events, summaryOf, max = MAX_FILES) {
	const files = new Map();
	let announced = 0;
	let answered = 0;
	let hidden = 0;
	for (const event of events) {
		if (event?.type !== "workspace/changes") continue;
		announced += 1;
		let summary;
		try { summary = summaryOf(event.seq); } catch { summary = undefined; }
		if (!summary || !Array.isArray(summary.files)) continue;
		answered += 1;
		// A turn's own list is capped by the host; the files past its cap are only counted.
		if (Number.isInteger(summary.total)) hidden = Math.max(hidden, summary.total - summary.files.length);
		for (const f of summary.files) {
			const path = typeof f?.display === "string" && f.display !== "" ? f.display : f?.path;
			if (typeof path !== "string" || path === "") continue;
			const row = files.get(path) ?? { path, added: 0, removed: 0 };
			row.added += Number.isFinite(f.added) ? f.added : 0;
			row.removed += Number.isFinite(f.deleted) ? f.deleted : 0;
			if (f.binary === true) row.binary = true;
			files.set(path, row);
		}
	}
	if (announced > 0 && answered === 0) return null;
	const rows = [...files.values()];
	return {
		files: rows.slice(0, max),
		more: Math.max(0, rows.length - max) + hidden,
		partial: answered < announced,
	};
}

export function createSessionInfoRoutes({ sessions, projections, query, changes, titles, eventsOf, apiRpc, readJson, queue, logger }) {
	const get = (fn) => {
		try { return fn(); } catch { return undefined; }
	};

	async function dormantStats(sessionId) {
		const svc = get(query);
		if (typeof svc?.observeSession !== "function") return null;
		const signal = AbortSignal.timeout(OBSERVE_TIMEOUT_MS);
		const observe = () => svc.observeSession(sessionId, { projectionMode: "all", signal });
		// Cold folds are expensive: they share the turn outline's one-at-a-time queue.
		const q = get(queue);
		const work = q ? q.run(observe, { signal }) : observe();
		let abandoned = false;
		const release = (lease) => get(() => lease?.[Symbol.dispose]?.());
		work.then((lease) => { if (abandoned) release(lease); }, () => {});
		let onAbort;
		try {
			const lease = await Promise.race([
				work,
				new Promise((_, reject) => {
					onAbort = () => reject(signal.reason);
					signal.addEventListener("abort", onAbort, { once: true });
				}),
			]);
			try { return statsOf(lease?.projections?.values?.sessionStats); } finally { release(lease); }
		} catch (err) {
			abandoned = true;
			logger?.debug?.(`mobile-remote: session info stats ${sessionId}: ${err?.code ?? err?.name ?? "failed"}`);
			return null;
		} finally {
			signal.removeEventListener("abort", onAbort);
		}
	}

	async function info(res, sessionId) {
		const live = get(() => sessions()?.get(sessionId));
		const body = { ok: true, sessionId, canRename: typeof get(titles)?.rename === "function" };
		const stats = live
			? statsOf(get(() => projections()?.snapshot(live, ["sessionStats"])?.values?.sessionStats))
			: await dormantStats(sessionId);
		if (stats) body.stats = stats;
		const ws = get(changes);
		if (live && typeof ws?.summary === "function") {
			const changed = changedFilesOf(eventsOf(live), (seq) => ws.summary(sessionId, seq));
			if (changed) {
				body.files = changed.files;
				if (changed.more > 0) body.filesMore = changed.more;
				if (changed.partial) body.filesPartial = true;
			}
		}
		sendJson(res, 200, body);
	}

	async function rename(req, res) {
		const body = await readJson(req, res);
		if (body === undefined) return;
		const sessionId = typeof body?.sessionId === "string" ? body.sessionId : "";
		const title = typeof body?.title === "string" ? body.title.trim() : "";
		if (!sessionId) return sendError(res, 400, "bad-request", "missing sessionId");
		if (!title || [...title].length > MAX_TITLE_CHARS) return sendError(res, 400, "bad-request", `title must be 1..${MAX_TITLE_CHARS} characters`);
		if (typeof get(titles)?.rename !== "function") return sendError(res, 503, "rename-unavailable", "this computer's DSH cannot rename sessions");
		try {
			const accepted = await apiRpc("session.rename", { sessionId, title });
			sendJson(res, 200, { ok: true, title: typeof accepted?.title === "string" ? accepted.title : title });
		} catch (err) {
			if (isEndpointUnavailable(err)) return sendError(res, 503, "rename-unavailable", "this computer's DSH cannot rename sessions");
			sendError(res, ...rpcError(err, "rename-failed"));
		}
	}

	return async function handleSessionInfo(req, res, rest, method, url) {
		if (rest === "/session-info") {
			if (method !== "GET" && method !== "HEAD") { sendError(res, 405, "method-not-allowed"); return true; }
			const sessionId = url?.searchParams?.get("sessionId") ?? "";
			if (!sessionId) { sendError(res, 400, "bad-request", "missing sessionId"); return true; }
			await info(res, sessionId);
			return true;
		}
		if (rest === "/session-rename") {
			if (method !== "POST") { sendError(res, 405, "method-not-allowed"); return true; }
			await rename(req, res);
			return true;
		}
		return false;
	};
}
