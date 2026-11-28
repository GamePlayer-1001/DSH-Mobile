/**
 * Agent Team task board from the phone (plan appendix D #6). Read-only.
 *
 * What the host exposes (checked 2026-11-25 on 0.2.2-rc.5 and 0.2.3-alpha.2): `@deepseek-ai/dsh-agent-team`
 * registers `ctx.agentTeams` (TeamService, mounted by dsh-base). Every method takes the exact LIVE calling Agent:
 *   isEnabled(agent)   whether Team mode is on for the agent's tree (saved on the root session)
 *   listTasks(agent)   the shared board of the tree's root: non-deleted tasks in creation order
 *                      { id, revision, subject, description, status: pending|in_progress|completed,
 *                        blockedBy, writeScopes, ownerId?, ownerName?, ready, writeScopeWarnings }
 * Task mutations exist (createTask / updateTask) but need a live member Agent as the actor and its authority
 * rules (owner or lead); the phone is neither, so it only reads. Team members are subagents: their conversations
 * are already listed by /api/subagents and open like any session; a task's ownerId is such a session id.
 * There is no read for a dormant tree (the board lives in the lead's session log, read through a projection that
 * needs the live session), so a session that is not active answers `tasks: null`, like /api/todos.
 *
 * Route (under /api):
 *   GET /team/tasks?sessionId=<any member of the tree>
 *     → { ok, sessionId, enabled: boolean|null, tasks: [task] | null }
 *   503 team-unavailable when the host has no Team service.
 */
import { sendError, sendJson } from "./http-util.js";

/** Feature name in /bootstrap `features` (the app's PluginFeature.agentTeam). */
export const AGENT_TEAM_FEATURE = "agent-team";

const MAX_TASKS = 256; // the host's default maxTasks
const TEXT_MAX = 4000;

const str = (v) => (typeof v === "string" ? v : undefined);
const clamp = (s, max) => (typeof s === "string" && s.length > max ? `${s.slice(0, max)}…` : s);

/** The fields of one TeamTaskView the phone shows. */
export function teamTaskView(t) {
	if (!t || typeof t !== "object" || typeof t.id !== "string") return null;
	return {
		id: t.id,
		subject: clamp(str(t.subject) ?? "", 500),
		description: clamp(str(t.description) ?? "", TEXT_MAX),
		status: ["pending", "in_progress", "completed"].includes(t.status) ? t.status : "unknown",
		ready: t.ready === true,
		blockedBy: Array.isArray(t.blockedBy) ? t.blockedBy.filter((x) => typeof x === "string").slice(0, 64) : [],
		ownerId: str(t.ownerId) ?? null,
		ownerName: str(t.ownerName) ?? null,
		writeScopes: Array.isArray(t.writeScopes) ? t.writeScopes.filter((x) => typeof x === "string").slice(0, 32) : [],
		warnings: Array.isArray(t.writeScopeWarnings) ? t.writeScopeWarnings.filter((x) => typeof x === "string").slice(0, 16) : [],
	};
}

/**
 * @param {{ service: () => any, agents: () => any, logger?: any }} deps
 *   `service()` is the host's ctx.agentTeams or undefined; `agents()` the host's agent registry (live agents).
 */
export function createTeamRoutes({ service, agents, logger }) {
	const get = (fn) => {
		try { return fn(); } catch { return undefined; }
	};
	return async function handleTeam(req, res, rest, method, url) {
		if (rest !== "/team/tasks") return false;
		if (method !== "GET" && method !== "HEAD") { sendError(res, 405, "method-not-allowed"); return true; }
		const svc = get(service);
		if (!svc || typeof svc.listTasks !== "function") {
			sendError(res, 503, "team-unavailable", "this computer's DSH does not offer agent teams");
			return true;
		}
		const sessionId = url?.searchParams?.get("sessionId") ?? "";
		if (!sessionId) { sendError(res, 400, "bad-request", "missing sessionId"); return true; }
		const agent = get(() => agents()?.get?.(sessionId));
		if (!agent) {
			sendJson(res, 200, { ok: true, sessionId, enabled: null, tasks: null });
			return true;
		}
		let enabled = null;
		try {
			if (typeof svc.isEnabled === "function") enabled = svc.isEnabled(agent) === true;
		} catch (err) {
			logger?.debug?.(`mobile-remote: team isEnabled ${sessionId}: ${err?.message ?? err}`);
		}
		try {
			const list = await svc.listTasks(agent);
			const tasks = (Array.isArray(list) ? list : []).slice(0, MAX_TASKS).map(teamTaskView).filter(Boolean);
			sendJson(res, 200, { ok: true, sessionId, enabled, tasks });
		} catch (err) {
			// The tree's root can be offline mid-restore; the board is then not readable, which is not an error.
			logger?.debug?.(`mobile-remote: team listTasks ${sessionId}: ${err?.message ?? err}`);
			sendJson(res, 200, { ok: true, sessionId, enabled, tasks: null });
		}
		return true;
	};
}
