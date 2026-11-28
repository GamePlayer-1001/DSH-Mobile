/**
 * HTTP routes: read-only git views.
 *
 * Moved verbatim out of handleApi in lib/index.js (T-53). `deps` is the plugin's live state (see
 * routeDeps in lib/index.js). A request that is not one of these sets miss.now and returns NOT_HANDLED, so
 * handleApi goes on (see runRouteGroups in ./route-groups.js).
 */
import { requireGet, sendJson } from "../http-util.js";
import { NOT_HANDLED } from "./route-groups.js";

export async function handleGitRoutes(deps, req, res, url, rest, method, miss) {
	const {
		ctx, error, gitRead,
	} = deps;
	if (new Set(["/git/capabilities", "/git/repository", "/git/branches", "/git/graph", "/git/commit", "/git/worktree", "/git/preview"]).has(rest)) {
		if (requireGet(method, res)) return;
		const sessionId = url.searchParams.get("sessionId") ?? "";
		if (!sessionId) return error(res, 400, "bad-request", "sessionId is required");
		try {
			let value;
			if (rest === "/git/capabilities") value = { git: await gitRead.capabilitiesForSession(sessionId) };
			else if (rest === "/git/repository") value = await gitRead.repositoryForSession(sessionId);
			else {
				const repositoryId = url.searchParams.get("repositoryId") ?? "";
				if (!repositoryId) return error(res, 400, "bad-request", "repositoryId is required");
				if (rest === "/git/branches") value = await gitRead.branches(sessionId, repositoryId);
				else if (rest === "/git/worktree") value = await gitRead.worktree(sessionId, repositoryId);
				else if (rest === "/git/preview") value = await gitRead.preview(sessionId, repositoryId, { kind: url.searchParams.get("kind"), snapshotId: url.searchParams.get("snapshotId"), path: url.searchParams.get("path"), oid: url.searchParams.get("oid") });
				else if (rest === "/git/graph") {
					let tips;
					const rawTips = url.searchParams.get("tips");
					if (rawTips !== null) {
						try { tips = JSON.parse(rawTips); } catch { return error(res, 400, "bad-request", "tips must be JSON"); }
					}
					value = await gitRead.graph(sessionId, repositoryId, { tips, snapshotId: url.searchParams.get("snapshotId") ?? undefined, cursor: url.searchParams.get("cursor") ?? undefined, limit: url.searchParams.get("limit") ?? undefined });
				} else if (rest === "/git/commit") value = await gitRead.commit(sessionId, repositoryId, url.searchParams.get("oid") ?? "", { filesCursor: url.searchParams.get("filesCursor") ?? undefined, filesLimit: url.searchParams.get("filesLimit") ?? undefined });
				else return error(res, 404, "not-found");
			}
			sendJson(res, 200, { ok: true, ...value });
		} catch (err) {
			// External providers may include host paths or credentials in messages:
			// only expose stable mobile error codes, never raw provider details.
			const known = new Set(["session-not-found", "workspace-not-allowed", "not-git-repository", "git-provider-unavailable", "repository-not-authorized", "graph-stale", "graph-tip-invalid", "graph-too-many-tips", "invalid-oid", "invalid-files-cursor", "git-command-failed", "git-output-too-large", "provider-incompatible", "preview-invalid", "preview-file-not-found"]);
			const code = known.has(err?.code) ? err.code : "git-provider-unavailable";
			const status = Number(err?.status);
			ctx.logger.warn?.(`mobile-remote: Git read failed (${code}): ${err?.message ?? err}`);
			return error(res, Number.isInteger(status) && status >= 400 && status <= 599 ? status : 503, code);
		}
		return;
	}
	miss.now = true;
	return NOT_HANDLED;
}
