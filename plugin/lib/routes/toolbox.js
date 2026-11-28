/**
 * HTTP routes: the toolbox (T-52, plan §5.8). Listing hand-made tools in this PC's toolbox folder, one tool's
 * package, an agent offer's snapshot and the phone's answer. The logic is lib/toolbox.js; this group only routes.
 */
import { NOT_HANDLED } from "./route-groups.js";

export async function handleToolboxRoutes(deps, req, res, url, rest, method, miss) {
	if (!rest.startsWith("/toolbox/")) {
		miss.now = true;
		return NOT_HANDLED;
	}
	if (await deps.toolbox.handle(req, res, rest, method, url)) return;
	return NOT_HANDLED;
}
