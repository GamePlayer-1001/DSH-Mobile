/**
 * What a device paired as a computer may ask this computer (D23, T-89/T-94): default deny. It reads the agents
 * allowed into the team discussion (lib/acp/wire.js decides which, and refuses every write), their images, and a
 * `/bootstrap` without sessions. Everything else is a phone's: files, DSH sessions, prompts, approvals, settings,
 * the event stream. T-95 adds what a discussion needs here, one path at a time.
 */
import { parseHubSessionId } from "../acp/hub.js";

export function computerMayAsk(method, rest, url) {
	if (rest === "/agents" || rest.startsWith("/agents/")) return true; // the Hub's own checks follow
	if (method !== "GET" && method !== "HEAD") return false;
	if (rest === "/bootstrap") return true;
	return rest === "/attachment" && parseHubSessionId(url.searchParams.get("sessionId")) !== null;
}
