/**
 * Screen control (plan §5.15, D28, T-99): the five agent tools and their strict argument checks.
 *
 * Only the website APK built with screen control (Android flavor `site`, DSH_SCREEN_CONTROL=true) can answer them;
 * the Play build and iOS never announce it, so the agent never sees these tools for them.
 * The phone checks the same rules again (dsh-mobile-app/lib/screen_control/screen_action.dart).
 *
 * Arguments (the text to type above all) and the observed screen are user data. Nothing in this file logs them.
 */

export const SCREEN_ACTIONS = Object.freeze(["observe", "tap", "swipe", "type", "back"]);
export const SCREEN_TOOL_NAMES = Object.freeze(Object.fromEntries(SCREEN_ACTIONS.map((a) => [a, `phone_screen_${a}`])));

export const MAX_GOAL = 200;
export const MAX_TYPE_TEXT = 1000;
/** Screen coordinates are physical pixels of the phone's screen (observe reports its size). */
export const MAX_COORD = 10_000;
/** A swipe lasts at most 1 s, so a Stop never waits behind a gesture for longer than that. */
export const MIN_SWIPE_MS = 50;
export const MAX_SWIPE_MS = 1000;
export const DEFAULT_SWIPE_MS = 300;
/** Node ids are the `n<number>` labels of the latest observation. */
export const NODE_RE = /^n\d{1,4}$/;

// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/;

const exact = (args, allowed) => {
	if (args === null || typeof args !== "object" || Array.isArray(args)) return "arguments must be an object";
	const extra = Object.keys(args).filter((k) => !allowed.includes(k));
	return extra.length > 0 ? `unknown argument: ${extra[0].slice(0, 40)}` : undefined;
};
const goalOf = (v) => {
	if (v === undefined) return { ok: true, value: undefined };
	if (typeof v !== "string") return { ok: false, error: "goal must be a string" };
	const g = v.trim();
	if (g.length > MAX_GOAL) return { ok: false, error: `goal is longer than ${MAX_GOAL} characters` };
	if (CONTROL.test(g)) return { ok: false, error: "goal contains control characters" };
	return { ok: true, value: g === "" ? undefined : g };
};
const coord = (v, name) => (Number.isInteger(v) && v >= 0 && v <= MAX_COORD ? undefined : `${name} must be a whole number from 0 to ${MAX_COORD}`);
const withGoal = (a, value) => {
	const g = goalOf(a.goal);
	if (!g.ok) return g;
	return { ok: true, value: g.value === undefined ? value : { ...value, goal: g.value } };
};

const VALIDATORS = {
	observe: (a) => {
		const bad = exact(a, ["goal"]);
		return bad ? { ok: false, error: bad } : withGoal(a, {});
	},
	tap: (a) => {
		const bad = exact(a, ["x", "y", "node", "goal"]);
		if (bad) return { ok: false, error: bad };
		if (a.node !== undefined) {
			if (a.x !== undefined || a.y !== undefined) return { ok: false, error: "give either node or x and y, not both" };
			if (typeof a.node !== "string" || !NODE_RE.test(a.node)) return { ok: false, error: "node must be an id like n12 from the latest phone_screen_observe" };
			return withGoal(a, { node: a.node });
		}
		const e = coord(a.x, "x") ?? coord(a.y, "y");
		return e ? { ok: false, error: e } : withGoal(a, { x: a.x, y: a.y });
	},
	swipe: (a) => {
		const bad = exact(a, ["x1", "y1", "x2", "y2", "ms", "goal"]);
		if (bad) return { ok: false, error: bad };
		const e = coord(a.x1, "x1") ?? coord(a.y1, "y1") ?? coord(a.x2, "x2") ?? coord(a.y2, "y2");
		if (e) return { ok: false, error: e };
		if (a.x1 === a.x2 && a.y1 === a.y2) return { ok: false, error: "a swipe must move: use phone_screen_tap for a tap" };
		const ms = a.ms ?? DEFAULT_SWIPE_MS;
		if (!Number.isInteger(ms) || ms < MIN_SWIPE_MS || ms > MAX_SWIPE_MS) return { ok: false, error: `ms must be a whole number from ${MIN_SWIPE_MS} to ${MAX_SWIPE_MS}` };
		return withGoal(a, { x1: a.x1, y1: a.y1, x2: a.x2, y2: a.y2, ms });
	},
	type: (a) => {
		const bad = exact(a, ["text", "node", "enter", "goal"]);
		if (bad) return { ok: false, error: bad };
		if (typeof a.text !== "string" || a.text.length === 0) return { ok: false, error: "text must be a non-empty string" };
		if (a.text.length > MAX_TYPE_TEXT) return { ok: false, error: `text is longer than ${MAX_TYPE_TEXT} characters` };
		if (CONTROL.test(a.text.replace(/\n/g, ""))) return { ok: false, error: "text contains control characters" };
		if (a.node !== undefined && (typeof a.node !== "string" || !NODE_RE.test(a.node))) return { ok: false, error: "node must be an id like n12 from the latest phone_screen_observe" };
		if (a.enter !== undefined && typeof a.enter !== "boolean") return { ok: false, error: "enter must be true or false" };
		return withGoal(a, { text: a.text, ...(a.node === undefined ? {} : { node: a.node }), ...(a.enter ? { enter: true } : {}) });
	},
	back: (a) => {
		const bad = exact(a, ["goal"]);
		return bad ? { ok: false, error: bad } : withGoal(a, {});
	},
};

/** @returns {{ok: true, value: object} | {ok: false, error: string}} The error never repeats the argument values. */
export const validateScreenAction = (action, args) => {
	const v = VALIDATORS[action];
	return v ? v(args ?? {}) : { ok: false, error: "unknown action" };
};

const GOAL = { type: "string", maxLength: MAX_GOAL, description: "What you are trying to get done on the phone, in a few words. The user sees it when asked to approve." };
const C = (d) => ({ type: "integer", minimum: 0, maximum: MAX_COORD, description: d });
const NODE = { type: "string", pattern: NODE_RE.source, description: "A node id (like n12) from the latest phone_screen_observe" };
const ASKS = "Every step needs the user's approval on the phone unless they allowed the whole task; a Stop or a password field on screen ends that.";

/** Model-facing tool definitions. Strictly closed objects. */
export const SCREEN_TOOL_SPECS = Object.freeze({
	observe: {
		description: `Read what is on the user's phone screen now: the foreground app, the screen size in pixels, and its visible elements as lines \`n<id> <role> "<text>" [x1,y1,x2,y2] <flags>\`. Call it before acting and again after each action to see the result. ${ASKS}`,
		parameters: { type: "object", additionalProperties: false, properties: { goal: GOAL } },
	},
	tap: {
		description: `Tap on the user's phone screen: an element by its node id from the latest phone_screen_observe (preferred), or a point in screen pixels. ${ASKS}`,
		parameters: { type: "object", additionalProperties: false, properties: { node: NODE, x: C("Screen x in pixels"), y: C("Screen y in pixels"), goal: GOAL } },
	},
	swipe: {
		description: `Swipe on the user's phone screen from (x1, y1) to (x2, y2) in screen pixels, e.g. to scroll. ${ASKS}`,
		parameters: {
			type: "object", additionalProperties: false, required: ["x1", "y1", "x2", "y2"],
			properties: { x1: C("Start x"), y1: C("Start y"), x2: C("End x"), y2: C("End y"), ms: { type: "integer", minimum: MIN_SWIPE_MS, maximum: MAX_SWIPE_MS, description: `Duration in milliseconds (default ${DEFAULT_SWIPE_MS})` }, goal: GOAL },
		},
	},
	type: {
		description: `Type text into the focused text field on the user's phone (or the field with the given node id), replacing what it holds. Never works in a password field: the user types passwords themselves. ${ASKS}`,
		parameters: {
			type: "object", additionalProperties: false, required: ["text"],
			properties: { text: { type: "string", minLength: 1, maxLength: MAX_TYPE_TEXT, description: "The text" }, node: NODE, enter: { type: "boolean", description: "Press the keyboard's enter/search key afterwards" }, goal: GOAL },
		},
	},
	back: {
		description: `Press Back on the user's phone. ${ASKS}`,
		parameters: { type: "object", additionalProperties: false, properties: { goal: GOAL } },
	},
});
