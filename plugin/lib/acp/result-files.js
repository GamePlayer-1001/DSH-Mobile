import { constants, closeSync, fstatSync, lstatSync, openSync, readSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, normalize, win32 } from "node:path";
import { isUtf8 } from "node:buffer";
import { isProtectedFile, isProtectedPath, isStillAt, realPathOf } from "../protected-paths.js";
import { serveFileDownload } from "../routes/files.js";
import { sendJson } from "../http-util.js";

const LIMIT = 512 * 1024;
const oid = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const fail = (code, status) => Object.assign(new Error(code), { code, status });
const safePath = (path) => typeof path === "string" && path.length > 0 && path.length <= 4096 &&
	!isAbsolute(path) && !win32.isAbsolute(path) && !/[\\:\x00-\x1f\x7f]/.test(path) &&
	path.split("/").every((part) => part && part !== "." && part !== ".." && part.toLowerCase() !== ".git");
/** D46: a file the turn's tools wrote outside the session folder is listed by its absolute path, as the host spells it. */
const outsidePath = (path) => typeof path === "string" && path.length <= 4096 && isAbsolute(path) && normalize(path) === path &&
	!/[\x00-\x1f\x7f]/.test(path) && path.split(/[\\/]/).every((part) => part !== "." && part !== ".." && part.toLowerCase() !== ".git");

/**
 * The real path an outside file is pinned to when the card is published: folders above it may be links (macOS /tmp),
 * the file itself may not. Null when it cannot be served at all (a link, a protected path, unresolvable).
 */
function pinOutside(path) {
	try {
		if (lstatSync(path).isSymbolicLink()) return null;
		const target = realPathOf(path);
		return isProtectedPath(target) ? null : target;
	} catch { return null; }
}

/** An outside file is served while its pinned real path is still itself (no link put in since), unprotected, one name. */
function outsideValid(target) {
	try {
		const st = lstatSync(target);
		return st.isFile() && st.nlink === 1 && realPathOf(target) === target && !isProtectedPath(target);
	} catch { return false; }
}

async function repositoryDirectories(root, git) {
	const value = await git(root, ["rev-parse", "--path-format=absolute", "--show-toplevel", "--absolute-git-dir", "--git-common-dir"]);
	const [top, dir, common, ...extra] = value.trimEnd().split("\n");
	if (extra.length || !dir || !common || realpathSync(top) !== root) throw fail("diff-unavailable", 409);
	return [dir, common].map((path) => {
		const real = realpathSync(path);
		if (isProtectedPath(real)) throw fail("file-not-authorized", 403);
		const st = statSync(real, { bigint: true });
		return `${real}\0${st.dev}:${st.ino}`;
	});
}

// The base and allow-list come from the published tracker state. Replacing the base or redirecting a
// pathname through a symlink invalidates the read, including for deleted paths with a missing suffix.
// D46: files outside the base that the card lists (absolute paths) are readable too, pinned to their real path at
// publication; never a protected path, a link, or a file with another name (a hard link), and never as a diff.
export async function resultFileScope(sessionId, base, files, isGit, head, git) {
	if (!base || !isAbsolute(base)) return null;
	try {
		const root = realpathSync(base);
		const directory = statSync(root, { bigint: true });
		if (!directory.isDirectory() || isProtectedPath(root)) return null;
		const paths = new Map(files.filter((f) => safePath(f.path)).map((f) => [f.path, {
			from: isGit && f.status === "R" && safePath(f.from) ? f.from : f.path,
		}]));
		for (const f of files) {
			const target = f.status !== "D" && outsidePath(f.path) ? pinOutside(f.path) : null;
			if (target) paths.set(f.path, { from: f.path, target });
		}
		if (!paths.size) return null;
		const valid = (path) => {
			const outside = paths.get(path)?.target;
			if (outside) return outsideValid(outside);
			try {
				const current = statSync(root, { bigint: true });
				const target = join(root, path);
				return current.dev === directory.dev && current.ino === directory.ino &&
					realpathSync(base) === root && realPathOf(target) === target && !isProtectedPath(target);
			} catch { return false; }
		};
		const directories = isGit ? await repositoryDirectories(root, git).catch(() => null) : null;
		return { sessionId, root, paths, valid, directories, head, git };
	} catch { return null; }
}

function currentText(target, authorized) {
	let fd;
	try {
		fd = openSync(target, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOFOLLOW ?? 0));
		const st = fstatSync(fd);
		if (!st.isFile() || !authorized() || isProtectedFile(st) || !isStillAt(target, st)) throw fail("file-not-authorized", 403);
		if (st.size > LIMIT) return { truncated: true };
		const buffer = Buffer.alloc(st.size);
		let n = 0;
		while (n < buffer.length) {
			const count = readSync(fd, buffer, n, buffer.length - n, n);
			if (!count) break;
			n += count;
		}
		const bytes = buffer.subarray(0, n);
		return !isUtf8(bytes) || bytes.includes(0) ? { binary: true } : { text: bytes.toString() };
	} catch (err) {
		if (err.code === "ENOENT") return { text: "", missing: true };
		throw err;
	} finally { if (fd !== undefined) closeSync(fd); }
}

async function baseline(scope, path) {
	if (!scope.head) return { text: "", missing: true };
	if (!oid.test(scope.head)) throw fail("diff-unavailable", 409);
	const { git, root, head } = scope;
	// Reading a partial clone must not fetch missing blobs, or start a process from a configured remote.
	const object = (args) => git(root, ["--no-lazy-fetch", "--no-replace-objects", ...args]);
	const row = await object(["ls-tree", "-z", head, "--", path]);
	if (!row) return { text: "", missing: true };
	const match = /^(100644|100755) blob ([0-9a-f]+)\t/.exec(row);
	if (!match || !oid.test(match[2]) || row.slice(match[0].length) !== path + "\0") throw fail("diff-unavailable", 409);
	const length = Number((await object(["cat-file", "-s", match[2]])).trim());
	if (!Number.isSafeInteger(length) || length < 0 || length > LIMIT) return { truncated: true };
	const text = await object(["cat-file", "blob", match[2]]);
	return text.includes("\0") || Buffer.byteLength(text) !== length ? { binary: true } : { text };
}

// Emit a unified hunk over the differing region. Inputs are immutable Git blob text and bytes read from the
// checked descriptor, so no diff subprocess can reopen the working path after the identity check.
function unified(path, from, old, current) {
	const quoted = (name) => /["\s]/.test(name) ? JSON.stringify(name) : name;
	const aPath = quoted("a/" + from), bPath = quoted("b/" + path);
	const rename = from !== path && !current.missing;
	const renamed = rename ? `diff --git ${aPath} ${bPath}\nrename from ${quoted(from)}\nrename to ${quoted(path)}\n` : "";
	if (rename && old.text === current.text) return renamed;
	if (old.text === current.text && old.missing === current.missing && from === path) return "";
	if (!old.text && !current.text) {
		return `diff --git ${aPath} ${bPath}\n${current.missing ? "deleted file" : "new file"} mode 100644\n`;
	}
	const lines = (text) => text.match(/[^\n]*(?:\n|$)/g).filter(Boolean);
	const a = lines(old.text), b = lines(current.text);
	let prefix = 0, suffix = 0;
	while (prefix < Math.min(a.length, b.length) && a[prefix] === b[prefix]) prefix++;
	while (suffix < Math.min(a.length, b.length) - prefix && a[a.length - 1 - suffix] === b[b.length - 1 - suffix]) suffix++;
	const start = Math.max(0, prefix - 3);
	const tails = Math.max(0, suffix - 3);
	const endA = a.length - tails, endB = b.length - tails;
	const header = (first, end) => `${end > first ? first + 1 : first},${end - first}`;
	const piece = (prefix, line) => prefix + (line.endsWith("\n") ? line : `${line}\n\\ No newline at end of file\n`);
	return [renamed, `--- ${old.missing ? "/dev/null" : aPath}\n+++ ${current.missing ? "/dev/null" : bPath}\n`,
		`@@ -${header(start, endA)} +${header(start, endB)} @@\n`,
		...a.slice(start, prefix).map((l) => piece(" ", l)),
		...a.slice(prefix, a.length - suffix).map((l) => piece("-", l)),
		...b.slice(prefix, b.length - suffix).map((l) => piece("+", l)),
		...a.slice(a.length - suffix, endA).map((l) => piece(" ", l)),
	].join("");
}

export async function serveResultFile({ req, res, method, scope, path, diff, allowed, error }) {
	const member = scope?.paths.get(path);
	if (!member) return error(res, 404, "result-file-not-found");
	const authorized = () => allowed() && scope.valid(path);
	if (!authorized()) return error(res, 403, "file-not-authorized");
	const target = member.target ?? join(scope.root, path);
	if (!diff) return serveFileDownload({
		error, failureDetail: () => undefined, protectedPathError: (res) => error(res, 403, "path-protected"), maxBytes: 64 * 1024 * 1024,
	}, req, res, target, method, authorized);

	if (!scope.directories || member.target) return error(res, 409, "diff-unavailable");
	try {
		if (!scope.valid(member.from)) throw fail("file-not-authorized", 403);
		const dirs = await repositoryDirectories(scope.root, scope.git);
		if (!dirs.every((d, i) => d === scope.directories[i])) throw fail("diff-unavailable", 409);
		const current = currentText(target, authorized);
		const old = await baseline(scope, member.from);
		if (!authorized() || !scope.valid(member.from)) throw fail("file-not-authorized", 403);
		const binary = Boolean(old.binary || current.binary);
		const limited = old.truncated || current.truncated;
		const bytes = Buffer.from(binary || limited ? "" : unified(path, member.from, old, current));
		return sendJson(res, 200, { ok: true, diff: bytes.subarray(0, LIMIT).toString(), binary, truncated: Boolean(limited || bytes.length > LIMIT) });
	} catch (err) {
		return error(res, err.status ?? 409, err.status ? err.code : "diff-unavailable");
	}
}
