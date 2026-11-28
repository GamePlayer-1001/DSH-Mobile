/**
 * Toolbox: packaging user tools on this PC and offering them to the phone (plan §5.8, T-52).
 *
 * A tool is a folder: `tool.json` + `index.html` + assets, at most 5 MB. The phone runs it in its own
 * sandboxed WebView (no network, no native APIs, its own storage). This file only reads and checks
 * folders and hands bytes to the phone; the sandbox is the app's job and does not trust anything here.
 *
 * Two ways a tool reaches the phone, both ending in a confirmation on the phone that names this PC:
 *   - by hand: folders in `<state dir>/toolbox/` are listed by `GET /api/toolbox/local`; the user picks one
 *     on the phone, confirms, and the app fetches `GET /api/toolbox/package?folder=<name>`;
 *   - by the agent: the `toolbox_offer_tool` agent tool packages any folder, snapshots its bytes (what the
 *     user approves is what gets installed) and sends the SSE frame `toolbox-offer`; the app asks, fetches
 *     `GET /api/toolbox/offers/<id>`, installs, and answers `POST /api/toolbox/offer-result`.
 *
 * Folders under the DSH home are refused (protected-paths.js), except this plugin's own toolbox folder.
 * Tool file contents are user data: never logged. Logs carry offer ids and tool ids only.
 */
import { randomUUID } from "node:crypto";
import { closeSync, constants as fsConstants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { hostname } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import { mobileRemoteStateDir } from "./auto-config.js";
import { createCapableTracker, GRACE_MS } from "./phone-announce.js";
import { isProtectedPath } from "./protected-paths.js";
import { readBody, sendError, sendJson } from "./http-util.js";

export const TOOLBOX_FEATURE = "toolbox-install";
/** The app announces "I can answer toolbox offers" with this header on its events stream. */
export const TOOLBOX_HEADER = "x-dsh-toolbox";
export const MANIFEST_SCHEMA = "dsh-mobile.tool/1";
export const MAX_TOOL_BYTES = 5 * 1024 * 1024;
export const MAX_FILES = 200;
export const MAX_PATH_LENGTH = 160;
export const TOOL_ID_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
/** File types a tool may carry. Anything else (executables, archives, symlinks) is refused. */
export const ALLOWED_EXTENSIONS = Object.freeze([
	"html", "htm", "css", "js", "mjs", "json", "txt", "md", "csv",
	"svg", "png", "jpg", "jpeg", "gif", "webp", "ico", "avif",
	"woff", "woff2", "ttf", "otf", "mp3", "wav", "ogg", "m4a", "mp4", "webm",
]);
export const OFFER_ASK_MS = 60_000;
export const OFFER_PENDING_MS = 75_000;
const OFFER_FETCH_MS = 5 * 60_000; // after "Install", the app has this long to download the snapshot
const MAX_PENDING_OFFERS = 4;
export const OFFER_STATUSES = Object.freeze(["installed", "declined", "timeout", "failed"]);
const TEXT_MAX = { name: 40, version: 20, description: 200 };

// eslint-disable-next-line no-control-regex
const clean = (v, max) => (typeof v === "string" ? v.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, max) : "");
const extOf = (p) => { const m = /\.([a-z0-9]+)$/i.exec(p); return m ? m[1].toLowerCase() : ""; };

/** The folder hand-made tools go in: `<state dir>/toolbox/`. */
export const toolboxDir = (stateDir = mobileRemoteStateDir()) => join(stateDir, "toolbox");

/**
 * `tool.json`, checked. Same rules as the app's `ToolManifest.parse` (dsh-mobile-app/lib/toolbox/tool_manifest.dart).
 * @returns {{ ok: true, value: object } | { ok: false, error: string }}
 */
export function validateManifest(raw) {
	if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return { ok: false, error: "tool.json must be a JSON object" };
	if (raw.schema !== undefined && raw.schema !== MANIFEST_SCHEMA) return { ok: false, error: `tool.json "schema" must be "${MANIFEST_SCHEMA}" when present` };
	if (typeof raw.id !== "string" || !TOOL_ID_RE.test(raw.id)) return { ok: false, error: "tool.json \"id\" must be 1-40 characters: lowercase letters, digits and '-', starting with a letter or digit" };
	if (raw.id.startsWith("builtin-")) return { ok: false, error: "tool.json \"id\" must not start with \"builtin-\" (reserved for the app's own tools)" };
	const name = clean(raw.name, TEXT_MAX.name + 1);
	if (name === "" || name.length > TEXT_MAX.name) return { ok: false, error: `tool.json "name" must be 1-${TEXT_MAX.name} characters` };
	const version = raw.version === undefined ? "1.0.0" : clean(raw.version, TEXT_MAX.version + 1);
	if (version === "" || version.length > TEXT_MAX.version) return { ok: false, error: `tool.json "version" must be 1-${TEXT_MAX.version} characters` };
	if (raw.description !== undefined && typeof raw.description !== "string") return { ok: false, error: "tool.json \"description\" must be a string" };
	return { ok: true, value: { schema: MANIFEST_SCHEMA, id: raw.id, name, version, description: clean(raw.description, TEXT_MAX.description) } };
}

/** A file path inside a tool, as the phone will store it. Same rules as the app. */
export function validToolPath(p) {
	if (typeof p !== "string" || p === "" || p.length > MAX_PATH_LENGTH) return false;
	if (!/^[A-Za-z0-9._\-/]+$/.test(p) || p.startsWith("/") || p.endsWith("/")) return false;
	const parts = p.split("/");
	if (parts.some((s) => s === "" || s === "." || s === ".." || s.startsWith("."))) return false;
	return ALLOWED_EXTENSIONS.includes(extOf(p));
}

/**
 * Reads and checks a tool folder. Returns the manifest and every file's bytes (tool.json left out).
 * Hidden entries (`.git`, `.DS_Store`) are skipped; symlinks, other file types and oversized folders are refused.
 * @returns {{ ok: true, manifest: object, files: { path: string, bytes: Buffer }[], size: number } | { ok: false, error: string }}
 */
const MANIFEST_MAX_BYTES = 64 * 1024;

/**
 * T-83 (audit 2026-11-26): tool.json was read before the walk's file-type checks, so a FIFO blocked the host's event
 * loop and a symlink to another file leaked its first bytes in the error. Opened without following a symlink and
 * without blocking, then checked to be a small regular file before it is read.
 */
function readManifestFile(path) {
	let fd;
	try {
		fd = openSync(path, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0));
	} catch (err) {
		if (err?.code === "ENOENT") return { ok: false, error: "the folder has no tool.json" };
		if (err?.code === "ELOOP") return { ok: false, error: "tool.json must be a file, not a link" };
		return { ok: false, error: "tool.json can't be read" };
	}
	try {
		const st = fstatSync(fd);
		if (!st.isFile()) return { ok: false, error: "tool.json must be a regular file" };
		if (st.size > MANIFEST_MAX_BYTES) return { ok: false, error: "tool.json is too big" };
		if (lstatSync(path).isSymbolicLink()) return { ok: false, error: "tool.json must be a file, not a link" }; // Windows: no O_NOFOLLOW
		return { ok: true, text: readFileSync(fd, "utf8") };
	} catch {
		return { ok: false, error: "tool.json can't be read" };
	} finally {
		try { closeSync(fd); } catch { /* closed */ }
	}
}

export function packageToolFolder(dir, { maxBytes = MAX_TOOL_BYTES, maxFiles = MAX_FILES } = {}) {
	let st;
	try { st = lstatSync(dir); } catch { return { ok: false, error: `no such folder: ${dir}` }; }
	if (!st.isDirectory()) return { ok: false, error: `not a folder: ${dir}` };
	const read = readManifestFile(join(dir, "tool.json"));
	if (!read.ok) return read;
	let manifestRaw;
	// T-83: no parser message: it quotes the file's first bytes, which went back to the phone and the agent.
	try { manifestRaw = JSON.parse(read.text); } catch { return { ok: false, error: "tool.json is not valid JSON" }; }
	const m = validateManifest(manifestRaw);
	if (!m.ok) return m;
	const files = [];
	let size = 0;
	const walk = (abs, rel) => {
		for (const ent of readdirSync(abs, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
			if (ent.name.startsWith(".")) continue;
			const relPath = rel === "" ? ent.name : `${rel}/${ent.name}`;
			const absPath = join(abs, ent.name);
			const est = lstatSync(absPath);
			if (est.isSymbolicLink()) throw new Error(`symlinks are not allowed in a tool: ${relPath}`);
			if (est.isDirectory()) { walk(absPath, relPath); continue; }
			if (!est.isFile()) throw new Error(`not a regular file: ${relPath}`);
			if (relPath === "tool.json") continue;
			if (!validToolPath(relPath)) throw new Error(`file not allowed in a tool (use letters, digits, '.', '-', '_' and one of: ${ALLOWED_EXTENSIONS.join(", ")}): ${relPath}`);
			size += est.size;
			if (size > maxBytes) throw new Error(`the tool is larger than ${Math.round(maxBytes / 1024 / 1024)} MB`);
			if (files.length >= maxFiles) throw new Error(`the tool has more than ${maxFiles} files`);
			files.push({ path: relPath, bytes: readFileSync(absPath) });
		}
	};
	try { walk(dir, ""); } catch (err) { return { ok: false, error: String(err?.message ?? err) }; }
	if (!files.some((f) => f.path === "index.html")) return { ok: false, error: "the folder has no index.html" };
	// The bytes read may differ from the sizes stat'ed (a file changed meanwhile): count what was read.
	size = files.reduce((n, f) => n + f.bytes.length, 0);
	if (size > maxBytes) return { ok: false, error: `the tool is larger than ${Math.round(maxBytes / 1024 / 1024)} MB` };
	return { ok: true, manifest: m.value, files, size };
}

/** What the phone downloads: the manifest and every file, base64. */
export const bundleBody = (pkg) => ({
	ok: true,
	tool: pkg.manifest,
	size: pkg.size,
	files: pkg.files.map((f) => ({ path: f.path, data: f.bytes.toString("base64") })),
});
/** What the phone shows before anything is downloaded. */
export const summaryOf = (pkg) => ({ ...pkg.manifest, size: pkg.size, fileCount: pkg.files.length });

/** Folder names in the toolbox folder that the phone may ask for by name. */
const validFolderName = (name) => typeof name === "string" && /^[A-Za-z0-9][A-Za-z0-9._ -]{0,79}$/.test(name) && !name.includes("..");

/** Hand-made tools: every folder in `<state dir>/toolbox/`, with its check result. */
export function listLocalTools(dir) {
	try { mkdirSync(dir, { recursive: true, mode: 0o700 }); } catch { /* listed as empty below */ }
	let entries = [];
	try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return []; }
	const out = [];
	for (const ent of entries.sort((a, b) => a.name.localeCompare(b.name))) {
		if (!ent.isDirectory() || !validFolderName(ent.name)) continue;
		const pkg = packageToolFolder(join(dir, ent.name));
		out.push(pkg.ok ? { folder: ent.name, ok: true, ...summaryOf(pkg) } : { folder: ent.name, ok: false, error: pkg.error });
		if (out.length >= 50) break;
	}
	return out;
}

/**
 * Where an agent-given path points, or an error. A relative path is a folder in the toolbox folder.
 * Folders in the DSH home are refused (keys and this plugin's state live there), except the toolbox folder.
 */
export function resolveToolPath(path, { dir, isProtected = isProtectedPath } = {}) {
	if (typeof path !== "string" || path.trim() === "") return { ok: false, error: "path is required" };
	const target = isAbsolute(path) ? resolve(path) : resolve(dir, path);
	let real;
	try { real = realpathSync(target); } catch { return { ok: false, error: `no such folder: ${target}` }; }
	let realDir = null;
	try { realDir = realpathSync(dir); } catch { /* the toolbox folder does not exist yet */ }
	const inToolbox = realDir !== null && (real === realDir || (relative(realDir, real) !== "" && !relative(realDir, real).startsWith("..") && !isAbsolute(relative(realDir, real))));
	if (inToolbox && real === realDir) return { ok: false, error: "give one tool's folder, not the toolbox folder itself" };
	if (!inToolbox && isProtected(real)) return { ok: false, error: "that folder is inside the DSH home and can't be sent to the phone" };
	return { ok: true, path: real };
}

const OFFER_TOOL = {
	name: "toolbox_offer_tool",
	description:
		"Offer a small offline tool to the user's DSH Mobile phone app (its Toolbox tab). The phone asks the user, naming this computer, and installs it only if they accept. " +
		"A tool is a folder with tool.json {\"id\": \"lowercase-id\", \"name\": \"Shown name\", \"version\": \"1.0.0\", \"description\": \"one line\"} and index.html, plus optional assets (css, js, images, fonts), at most 5 MB and 200 files. " +
		"It runs in a locked sandbox on the phone: no network at all (fetch, XHR, WebSocket and external URLs are blocked), no native APIs, no access to other tools or app data. " +
		"Local <script src>, <link rel=stylesheet href>, <img src> and CSS url() references are inlined by the phone; fetch() of the tool's own files does not work, so embed data in JS. " +
		"Save data with localStorage or IndexedDB (kept per tool, erased on uninstall). Inline scripts are allowed; eval and new Function are not. " +
		"`path` is the folder: absolute, or a folder name inside this plugin's toolbox folder.",
	parameters: {
		type: "object",
		properties: { path: { type: "string", description: "The tool's folder (absolute path, or a folder name in the toolbox folder)." } },
		required: ["path"],
		additionalProperties: false,
	},
};
const OFFER_OUTPUT = {
	type: "object",
	properties: { status: { type: "string", enum: [...OFFER_STATUSES] }, detail: { type: "string" } },
	required: ["status"],
	additionalProperties: false,
};

/**
 * @param {object} o
 * @param {object} o.ctx plugin context (`ctx.get("tools")`, `ctx.effect`, `ctx.logger`)
 * @param {(frame: object) => void} o.broadcast one SSE frame to every connected phone
 * @param {string} [o.pcName]
 * @param {string} [o.dir] the toolbox folder
 */
export function createToolbox({ ctx, broadcast, pcName, dir = toolboxDir(), now = Date.now, setTimer = setTimeout, clearTimer = clearTimeout, graceMs = GRACE_MS, isProtected = isProtectedPath } = {}) {
	const name = pcName || hostname();
	const offers = new Map(); // id -> { pkg, resolve, timer, phase: "asking" | "fetching", offAbort }
	let disposer = null;

	const settle = (id, result) => {
		const o = offers.get(id);
		if (!o) return false;
		offers.delete(id);
		clearTimer(o.timer);
		o.offAbort?.();
		broadcast({ type: "toolbox-offer-resolved", id, status: result.status });
		ctx?.logger?.debug?.(`mobile-remote: toolbox offer ${id} (${o.pkg.manifest.id}) → ${result.status}`);
		o.resolve(result);
		return true;
	};
	const arm = (id, ms, status, detail) => {
		const o = offers.get(id);
		if (!o) return;
		clearTimer(o.timer);
		o.timer = setTimer(() => settle(id, { status, detail }), ms);
		o.timer.unref?.();
	};

	let registered = false; // the host takes tools
	let native = false; // the host has the step-time `when`
	const addTool = () => {
		const tools = hostTools();
		if (!tools) return;
		try {
			disposer = tools.register(toolDef(), native ? { when: () => capable.active() } : undefined) ?? (() => {});
		} catch (err) {
			disposer = null;
			ctx?.logger?.warn?.(`mobile-remote: toolbox tool not registered (${err?.message ?? err})`);
		}
	};
	const removeTool = () => { try { disposer?.(); } catch { /* ignore */ } disposer = null; };
	// Like the phone tools (lib/phone-actions.js): a host without `when` sees the tool only while a phone that
	// announced `x-dsh-toolbox` is connected (plus a grace), so the agent is never offered what nobody can answer.
	const capable = createCapableTracker({
		header: TOOLBOX_HEADER, graceMs, setTimer, clearTimer,
		onActive: () => { if (registered && !native && disposer === null) addTool(); },
		onIdle: () => { if (!native) removeTool(); },
	});

	/** Package `path` and ask the phone. Resolves with the phone's answer. */
	const offer = (path, exec) => {
		if (!capable.active()) throw new Error("phone not connected: no DSH Mobile app that can install tools is connected to this computer right now. Tell the user to open the app, then try again.");
		if (offers.size >= MAX_PENDING_OFFERS) throw new Error("too many tool offers are waiting for the user");
		const where = resolveToolPath(path, { dir, isProtected });
		if (!where.ok) throw new Error(where.error);
		const pkg = packageToolFolder(where.path);
		if (!pkg.ok) throw new Error(`not a valid tool: ${pkg.error}`);
		const id = randomUUID();
		return new Promise((resolveOffer) => {
			const o = { pkg, resolve: resolveOffer, timer: null, phase: "asking", offAbort: null };
			offers.set(id, o);
			arm(id, OFFER_PENDING_MS, "timeout", "the phone did not answer in time");
			const signal = exec?.signal;
			if (signal) {
				const onAbort = () => settle(id, { status: "declined", detail: "the agent stopped this call" });
				if (signal.aborted) queueMicrotask(onAbort);
				else { signal.addEventListener("abort", onAbort, { once: true }); o.offAbort = () => signal.removeEventListener("abort", onAbort); }
			}
			broadcast({ type: "toolbox-offer", id, pcName: name, tool: summaryOf(pkg), expiresAt: now() + OFFER_ASK_MS });
		});
	};

	const hostTools = () => {
		let tools;
		try { tools = ctx?.get?.("tools"); } catch { tools = undefined; }
		if (typeof tools?.register !== "function") { try { tools = ctx?.tools; } catch { tools = undefined; } }
		return typeof tools?.register === "function" ? tools : undefined;
	};

	const toolDef = () => ({
		...OFFER_TOOL,
		output: { schema: OFFER_OUTPUT, render: (_a, v) => [{ type: "text", text: `toolbox_offer_tool: ${v.status}${v.detail ? ` (${v.detail})` : ""}` }] },
		async execute(args, exec) {
			const r = await offer(args?.path, exec);
			return r.detail ? { status: r.status, detail: r.detail } : { status: r.status };
		},
	});

	/** Registers the agent tool if the host takes tools (idempotent). Offered only while a toolbox phone is connected. */
	const register = () => {
		if (registered) return true;
		const tools = hostTools();
		if (!tools) return false;
		native = typeof tools.resolve === "function";
		if (native || capable.active()) {
			addTool();
			if (disposer === null && native) return false;
		}
		registered = true;
		ctx?.effect?.(() => () => {
			removeTool();
			registered = false;
			capable.dispose();
			for (const id of [...offers.keys()]) settle(id, { status: "declined", detail: "plugin stopped" });
		});
		return true;
	};

	/** The `/toolbox/*` routes. Returns false when [rest] is not one of them. */
	const handle = async (req, res, rest, method, url) => {
		if (rest === "/toolbox/local") {
			if (method !== "GET") return sendError(res, 405, "method-not-allowed"), true;
			sendJson(res, 200, { ok: true, pcName: name, folder: dir, tools: listLocalTools(dir) });
			return true;
		}
		if (rest === "/toolbox/package") {
			if (method !== "GET") return sendError(res, 405, "method-not-allowed"), true;
			const folder = url?.searchParams?.get("folder") ?? "";
			if (!validFolderName(folder)) return sendError(res, 400, "bad-request", "folder is required"), true;
			const pkg = packageToolFolder(join(dir, folder));
			if (!pkg.ok) return sendError(res, 422, "invalid-tool", pkg.error), true;
			sendJson(res, 200, bundleBody(pkg));
			return true;
		}
		const m = /^\/toolbox\/offers\/([0-9a-f-]{36})$/.exec(rest);
		if (m) {
			if (method !== "GET") return sendError(res, 405, "method-not-allowed"), true;
			const o = offers.get(m[1]);
			if (!o) return sendError(res, 404, "unknown-or-expired"), true;
			// The user said yes on the phone: give the download its own, longer deadline.
			if (o.phase === "asking") { o.phase = "fetching"; arm(m[1], OFFER_FETCH_MS, "timeout", "the phone did not finish installing"); }
			sendJson(res, 200, bundleBody(o.pkg));
			return true;
		}
		if (rest === "/toolbox/offer-result") {
			if (method !== "POST") return sendError(res, 405, "method-not-allowed"), true;
			let body;
			try { body = JSON.parse(await readBody(req, 8 * 1024)) ?? {}; } catch (err) {
				return sendError(res, err?.status === 413 ? 413 : 400, err?.status === 413 ? "payload-too-large" : "bad-request"), true;
			}
			const id = typeof body.id === "string" ? body.id : "";
			if (id === "" || id.length > 80 || !OFFER_STATUSES.includes(body.status)) return sendError(res, 400, "bad-request", "id and a known status are required"), true;
			const detail = clean(body.detail, 200);
			if (!settle(id, detail ? { status: body.status, detail } : { status: body.status })) return sendError(res, 404, "unknown-or-expired"), true;
			sendJson(res, 200, { ok: true });
			return true;
		}
		return false;
	};

	return {
		register,
		handle,
		offer,
		/** An open events stream of a phone that announced `x-dsh-toolbox: 1`. */
		attach: (res, req) => capable.attach(res, req),
		toolOffered: () => capable.active(),
		pendingCount: () => offers.size,
		dir,
	};
}

