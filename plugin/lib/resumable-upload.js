/** Authenticated, device-bound binary uploads. Checkpoints and commit receipts survive host restarts. */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { closeSync, constants as F, existsSync, fchmodSync, fchownSync, fstatSync, fsyncSync, ftruncateSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import { fileSha256 } from "./file-digest.js";
import { isProtectedFile, isProtectedPath, isStillAt, realPathOf, removeCreatedEntry } from "./protected-paths.js";
import { sendError, sendJson } from "./http-util.js";

export const UPLOAD_LIMITS = Object.freeze({ fileBytes: 48 * 1024 * 1024, chunkBytes: 256 * 1024, activePerOwner: 4, activeTotal: 32, stagedBytes: 512 * 1024 * 1024, receipts: 256, ttlMs: 24 * 60 * 60 * 1000 });
const ID = /^[a-f0-9]{32}$/;
const HASH = /^[a-f0-9]{64}$/;
/** Commit failures that no retry of the same task can get past: choosing the file again starts a new one. */
const PERMANENT = new Set(["upload-target-changed", "upload-workspace-changed", "upload-checksum", "upload-target-readonly", "path-protected", "link-not-allowed", "not-a-file"]);
const DORMANT_CWD_MS = 60_000;
const fail = (status, code) => { throw Object.assign(new Error(code), { status, code }); };
const identity = (s) => ({ dev: s.dev, ino: s.ino, size: s.size, mtimeMs: s.mtimeMs, ctimeMs: s.ctimeMs });
const sameFile = (a, b) => a && b && a.dev === b.dev && a.ino === b.ino;
const sameVersion = (a, b) => a === null ? b === null : sameFile(a, b) && a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;
function targetVersion(path) {
  try {
    const st = lstatSync(path);
    if (st.isSymbolicLink()) fail(400, "link-not-allowed");
    if (!st.isFile()) fail(400, "not-a-file");
    if (isProtectedFile(st)) fail(403, "path-protected");
    return identity(st);
  } catch (e) { if (e.code === "ENOENT") return null; throw e; }
}

function writeFully(fd, data, position) {
  for (let written = 0; written < data.length; ) {
    const n = writeSync(fd, data, written, data.length - written, position + written);
    if (n <= 0) fail(503, "upload-storage-unavailable");
    written += n;
  }
}

/** One bounded binary body; partial/disconnected bodies never advance the checkpoint. */
export function readUploadChunk(req, limit = UPLOAD_LIMITS.chunkBytes) {
  return new Promise((resolve, reject) => {
    const chunks = []; let size = 0, done = false;
    const settle = (error) => {
      if (done) return;
      done = true;
      req.off("data", data); req.off("end", end); req.off("aborted", aborted); req.off("close", aborted);
      // IncomingMessage can emit error after aborted/close. Keep its error handler until GC;
      // releasing it here would turn a normal cancelled upload into an uncaught host exception.
      const body = error ? null : Buffer.concat(chunks, size);
      chunks.length = 0;
      error ? reject(error) : resolve(body);
    };
    const data = (b) => {
      size += b.length;
      if (size > limit) { req.pause(); settle(Object.assign(new Error("payload-too-large"), { status: 413, code: "payload-too-large" })); }
      else chunks.push(Buffer.from(b));
    };
    const end = () => settle();
    const errorEvent = () => settle(Object.assign(new Error("upload-interrupted"), { status: 400, code: "upload-interrupted" }));
    const aborted = () => { if (!req.complete) errorEvent(); };
    req.on("data", data); req.on("end", end); req.on("error", errorEvent); req.on("aborted", aborted); req.on("close", aborted);
  });
}

export class ResumableUploads {
  constructor({ dir, workspace, now = Date.now, limits = {}, afterPublish, cleanupMs = 15 * 60 * 1000 } = {}) {
    this.dir = dir; this.workspace = workspace; this.now = now; this.limits = { ...UPLOAD_LIMITS, ...limits };
    this.afterPublish = afterPublish; // Fault-injection seam: test a host crash after atomic publication.
    this.locks = new Map();
    this.cleanupMs = cleanupMs; this.cleanupTimer = null; this.orphanBytes = 0;
    this.startCleaner();
  }
  async locked(id, action) {
    const previous = this.locks.get(id) ?? Promise.resolve();
    const work = previous.catch(() => {}).then(action);
    this.locks.set(id, work);
    try { return await work; } finally { if (this.locks.get(id) === work) this.locks.delete(id); }
  }
  root() {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    if (!lstatSync(this.dir).isDirectory() || lstatSync(this.dir).isSymbolicLink()) fail(503, "upload-storage-unavailable");
  }
  startCleaner() {
    if (this.cleanupTimer === null) {
      this.cleanupTimer = setInterval(() => {
        if (this.locks.size || !existsSync(this.dir)) return;
        try { this.prune(); } catch { /* A storage failure cannot escape into the host. */ }
      }, this.cleanupMs);
      this.cleanupTimer.unref?.();
    }
  }
  dispose() { clearInterval(this.cleanupTimer); this.cleanupTimer = null; }
  filename(id, suffix = "json") { return join(this.dir, `${id}.${suffix}`); }
  load(id) {
    if (!ID.test(id)) fail(400, "bad-upload-id");
    try {
      const fd = openSync(this.filename(id), F.O_RDONLY | (F.O_NOFOLLOW ?? 0));
      try {
        const st = fstatSync(fd);
        if (!st.isFile() || st.size > 16384) fail(503, "upload-state-invalid");
        const task = JSON.parse(readFileSync(fd, "utf8"));
        if (!task || task.id !== id || typeof task.owner !== "string" || !HASH.test(task.owner) ||
            (task.quotaOwner !== undefined && (typeof task.quotaOwner !== "string" || !HASH.test(task.quotaOwner))) ||
            !["uploading", "committing", "committed"].includes(task.state) ||
            !Number.isSafeInteger(task.size) || task.size < 0 || task.size > this.limits.fileBytes ||
            !Number.isSafeInteger(task.offset) || task.offset < 0 || task.offset > task.size ||
            !Number.isSafeInteger(task.expiresAt) || task.expiresAt < 0 ||
            typeof task.sha256 !== "string" || !HASH.test(task.sha256) ||
            typeof task.sessionId !== "string" || typeof task.name !== "string" ||
            typeof task.dir !== "string" || typeof task.target !== "string") fail(503, "upload-state-invalid");
        return task;
      } finally { closeSync(fd); }
    } catch (e) { if (e.code === "ENOENT") fail(404, "upload-not-found"); throw e; }
  }
  save(task) {
    const tmp = this.filename(task.id, `${randomBytes(8).toString("hex")}.tmp`);
    let fd;
    try {
      fd = openSync(tmp, F.O_WRONLY | F.O_CREAT | F.O_EXCL, 0o600);
      writeFileSync(fd, JSON.stringify(task)); fsyncSync(fd); closeSync(fd); fd = undefined;
      renameSync(tmp, this.filename(task.id));
    } finally { if (fd !== undefined) closeSync(fd); try { unlinkSync(tmp); } catch {} }
  }
  owner(key, principal) {
    if (typeof key !== "string" || !HASH.test(key)) fail(400, "bad-upload-key");
    return createHash("sha256").update(`${principal}\0${key}`).digest("hex");
  }
  quotaOwner(principal) {
    // Unlike the per-upload capability, this remains stable across uploads by one authenticated principal.
    return createHash("sha256").update(`upload-quota-v1\0${principal}`).digest("hex");
  }
  owns(task, owner) {
    if (!timingSafeEqual(Buffer.from(task.owner, "hex"), Buffer.from(owner, "hex"))) fail(404, "upload-not-found");
  }
  authorize(task, owner) {
    this.owns(task, owner);
    if (this.now() >= task.expiresAt) fail(410, "upload-expired");
  }
  prune() {
    const tasks = [], names = readdirSync(this.dir), retained = new Map();
    const remove = path => { try { unlinkSync(path); } catch {} };
    const oldEnough = st => this.now() - st.mtimeMs >= this.limits.ttlMs;
    for (const name of names) {
      if (!/^[a-f0-9]{32}\.json$/.test(name)) continue;
      const id = name.slice(0, 32);
      let task;
      try { task = this.load(id); }
      catch {
        // Isolate an unreadable/corrupt record; do not fail every other device's creation.
        // Keep fresh evidence and avoid racing an in-flight task. Cleanup never follows a symlink.
        try { if (!this.locks.has(id) && oldEnough(lstatSync(this.filename(id)))) remove(this.filename(id)); } catch {}
        continue;
      }
      if (this.now() >= task.expiresAt && !this.locks.has(id)) {
        remove(this.filename(id, "part")); remove(this.filename(id));
        if (task.state !== "committed") this.removeStaged(task);
      } else {
        tasks.push(task); retained.set(id, task);
      }
    }
    this.orphanBytes = 0;
    for (const name of names) {
      const match = /^([a-f0-9]{32})\.(part|[a-f0-9]{16}\.tmp)$/.exec(name);
      if (!match || this.locks.has(match[1])) continue;
      const task = retained.get(match[1]);
      if (match[2] === "part" && task && task.state !== "committed") continue;
      const path = join(this.dir, name);
      try {
        const st = lstatSync(path);
        if (oldEnough(st)) remove(path);
        // Count retained/unremovable orphan bytes against the shared disk budget.
        if (existsSync(path) && st.isFile()) this.orphanBytes += st.size;
      } catch { /* Already removed or unavailable; no error escapes the periodic cleaner. */ }
    }
    return tasks;
  }
  /** Removes the staging copy inside the workspace; false = it is not there (never created, or already renamed). */
  removeStaged(task) {
    return Boolean(task.publishTemp && task.publishedIdentity && removeCreatedEntry(task.publishTemp, task.publishedIdentity));
  }
  discard(task) {
    if (task.state !== "committed") this.removeStaged(task);
    for (const suffix of ["part", "json"]) try { unlinkSync(this.filename(task.id, suffix)); } catch (e) { if (e.code !== "ENOENT") throw e; }
  }
  /**
   * Room for one more upload. Only unfinished, still viable uploads count against the active limits. Failed
   * ones give up their staging when space is needed; finished receipts make room oldest first (acknowledged
   * ones before others), taken from whichever device holds the most.
   */
  reserve(size, quotaOwner) {
    const tasks = this.prune();
    const active = tasks.filter(t => t.state !== "committed" && !t.failed);
    if (active.length >= this.limits.activeTotal || active.filter(t => !t.quotaOwner || t.quotaOwner === quotaOwner).length >= this.limits.activePerOwner) fail(429, "upload-capacity");
    let records = tasks.length, staged = tasks.reduce((n, t) => n + (t.state === "committed" ? 0 : t.size), size + this.orphanBytes);
    const full = () => records >= this.limits.receipts || staged > this.limits.stagedBytes;
    const idle = tasks.filter(t => !this.locks.has(t.id)).sort((a, b) => a.expiresAt - b.expiresAt);
    for (const t of idle.filter(t => t.state !== "committed" && t.failed)) {
      if (!full()) break;
      this.discard(t); records--; staged -= t.size;
    }
    const receipts = idle.filter(t => t.state === "committed");
    while (records >= this.limits.receipts && receipts.length) {
      const held = new Map();
      for (const t of receipts) held.set(t.quotaOwner, (held.get(t.quotaOwner) ?? 0) + 1);
      const rank = t => (t.released ? Number.MAX_SAFE_INTEGER : held.get(t.quotaOwner));
      let victim = 0;
      for (let i = 1; i < receipts.length; i++) if (rank(receipts[i]) > rank(receipts[victim])) victim = i;
      this.discard(receipts.splice(victim, 1)[0]); records--;
    }
    if (full()) fail(429, "upload-capacity");
  }
  async resolveTarget(sessionId, name) {
    if (typeof sessionId !== "string" || !sessionId || sessionId.length > 256) fail(400, "bad-session-id");
    if (typeof name !== "string" || !name.trim() || name !== name.trim() || name === "." || name === ".." || /[\\/:*?"<>|\0]/.test(name) || name.length > 255) fail(400, "invalid-name");
    const requested = await this.workspace(sessionId);
    if (typeof requested !== "string" || !requested) fail(404, "workspace-not-found");
    const dir = realPathOf(requested);
    if (isProtectedPath(dir) || isProtectedPath(join(dir, name))) fail(403, "path-protected");
    const st = statSync(dir);
    if (!st.isDirectory()) fail(400, "not-a-directory");
    return { dir, target: join(dir, name), directoryIdentity: identity(st) };
  }
  async checkTarget(task) {
    const current = await this.resolveTarget(task.sessionId, task.name);
    if (current.dir !== task.dir || !sameFile(current.directoryIdentity, task.directoryIdentity)) fail(409, "upload-workspace-changed");
    return current;
  }
  view(task) {
    return { ok: true, id: task.id, state: task.state, offset: task.offset, size: task.size, sha256: task.sha256, chunkBytes: this.limits.chunkBytes, expiresAt: task.expiresAt, ...(task.result ? { result: task.result } : {}) };
  }
  async create(body, owner, quotaOwner = owner) {
    const { id, sessionId, name, size, sha256 } = body;
    if (typeof id !== "string" || !ID.test(id) || typeof sha256 !== "string" || !HASH.test(sha256) || !Number.isSafeInteger(size) || size < 0 || size > this.limits.fileBytes) fail(400, "bad-upload-metadata");
    return this.locked("create", () => this.locked(id, async () => {
      this.root();
      if (existsSync(this.filename(id))) {
        const old = this.load(id); this.authorize(old, owner);
        if (old.sessionId !== sessionId || old.name !== name || old.size !== size || old.sha256 !== sha256) fail(409, "upload-id-conflict");
        if (!old.failed) {
          // Legacy checkpoints can be migrated only after proof of the original capability.
          if (!old.quotaOwner) { old.quotaOwner = quotaOwner; this.save(old); }
          return this.view(await this.recover(old));
        }
        this.discard(old); // The owner chose the same file again after a final failure: a new upload.
      }
      this.reserve(size, quotaOwner);
      const target = await this.resolveTarget(sessionId, name);
      const task = { id, owner, quotaOwner, sessionId, name, size, sha256, ...target, originalTarget: targetVersion(target.target), state: "uploading", offset: 0, expiresAt: this.now() + this.limits.ttlMs };
      // A process can die after creating an empty staging file but before saving creation.
      // It has no acknowledged checkpoint; retry the same creation from offset zero.
      if (existsSync(this.filename(id, "part"))) unlinkSync(this.filename(id, "part"));
      const fd = openSync(this.filename(id, "part"), F.O_RDWR | F.O_CREAT | F.O_EXCL | (F.O_NOFOLLOW ?? 0), 0o600);
      try { fsyncSync(fd); } finally { closeSync(fd); }
      try { this.save(task); } catch (e) { try { unlinkSync(this.filename(id, "part")); } catch {} throw e; }
      return this.view(task);
    }));
  }
  async status(id, owner) {
    return this.locked(id, async () => {
      const task = this.load(id); this.authorize(task, owner);
      return this.view(await this.recover(task));
    });
  }
  async chunk(id, owner, offset, data, digest) {
    return this.locked(id, async () => {
      const task = this.load(id); this.authorize(task, owner);
      if (task.state !== "uploading") fail(409, "upload-already-submitted");
      await this.checkTarget(task);
      if (!Number.isSafeInteger(offset) || offset < 0 || !data.length || data.length > this.limits.chunkBytes || offset + data.length > task.size || !HASH.test(digest ?? "")) fail(400, "bad-upload-chunk");
      if (createHash("sha256").update(data).digest("hex") !== digest) fail(422, "upload-chunk-checksum");
      const fd = openSync(this.filename(id, "part"), F.O_RDWR | (F.O_NOFOLLOW ?? 0));
      try {
        if (!fstatSync(fd).isFile() || fstatSync(fd).size < task.offset) fail(409, "upload-checkpoint-lost");
        ftruncateSync(fd, task.offset); // A crash before the receipt may leave unacknowledged tail bytes.
        if (offset < task.offset && offset + data.length <= task.offset) {
          const previous = Buffer.alloc(data.length);
          const n = readSync(fd, previous, 0, previous.length, offset);
          if (n !== data.length || !previous.equals(data)) fail(409, "upload-chunk-conflict");
          return this.view(task);
        }
        if (offset !== task.offset) fail(409, "upload-offset-conflict");
        writeFully(fd, data, offset);
        fsyncSync(fd);
        task.offset += data.length; this.save(task);
        return this.view(task);
      } finally { closeSync(fd); }
    });
  }
  async complete(task) {
    task.state = "committed";
    task.result = { ok: true, path: task.target, bytes: task.size, sha256: task.sha256 };
    this.save(task);
    try { unlinkSync(this.filename(task.id, "part")); } catch {}
    return task;
  }
  async recover(task) {
    if (task.state !== "committing") return task;
    await this.checkTarget(task);
    let fd;
    try {
      fd = openSync(task.target, F.O_RDONLY | (F.O_NOFOLLOW ?? 0) | (F.O_NONBLOCK ?? 0));
      const st = fstatSync(fd);
      if (sameFile(st, task.publishedIdentity) && st.isFile() && st.size === task.size && isStillAt(task.target, st) && await fileSha256(fd, { path: task.target, ...identity(st) }) === task.sha256) return this.complete(task);
    } catch (e) { if (e.code !== "ENOENT") throw e; }
    finally { if (fd !== undefined) closeSync(fd); }
    // Publication has not occurred; a retry may finish it, after the same target checks.
    return task;
  }
  /** Copies the verified bytes beside the target with the permissions the published file will have. */
  stage(task) {
    // Replacing a file keeps its permission bits (and, where this process may, owner and group); a new file gets
    // what the whole-file upload gives one (0644 under the umask). Publication is an atomic rename, so other hard
    // links to a replaced file keep the old content, and extended attributes / ACLs are not carried over:
    // writing in place would keep them but could leave a half-written file behind.
    const previous = task.originalTarget ? lstatSync(task.target) : null;
    // The whole-file upload cannot write a read-only file; a rename could, so say no here too.
    if (previous && !(previous.mode & 0o222)) fail(403, "upload-target-readonly");
    const tmp = join(task.dir, `.dsh-upload-${task.id}-${randomBytes(8).toString("hex")}.tmp`);
    const source = openSync(this.filename(task.id, "part"), F.O_RDONLY | (F.O_NOFOLLOW ?? 0));
    let out;
    try {
      out = openSync(tmp, F.O_WRONLY | F.O_CREAT | F.O_EXCL | (F.O_NOFOLLOW ?? 0), previous ? 0o600 : 0o644);
      const created = fstatSync(out);
      task.publishTemp = tmp; task.publishedIdentity = identity(created);
      if (!created.isFile() || !isStillAt(tmp, created)) fail(409, "upload-workspace-changed");
      this.save(task); // A crash while copying leaves a record that names the file to remove.
      const buffer = Buffer.alloc(1024 * 1024);
      for (let at = 0, n; (n = readSync(source, buffer, 0, buffer.length, at)) > 0; at += n) writeFully(out, buffer.subarray(0, n), at);
      if (previous && process.platform !== "win32") {
        try { fchownSync(out, previous.uid, previous.gid); }
        catch { try { fchownSync(out, process.getuid(), previous.gid); } catch { /* not a member: our own group */ } }
        fchmodSync(out, previous.mode & 0o777); // set-id bits are dropped, as a write by this user would
      }
      fsyncSync(out);
      task.state = "committing"; task.publishedIdentity = identity(fstatSync(out));
      this.save(task); // Durable receipt before publication closes the lost-reply/restart ambiguity.
    } finally { closeSync(source); if (out !== undefined) closeSync(out); }
  }
  async publish(task) {
    await this.checkTarget(task);
    if (task.offset !== task.size) fail(409, "upload-incomplete");
    if (!sameVersion(task.originalTarget, targetVersion(task.target))) fail(409, "upload-target-changed");
    if (task.state === "uploading") {
      this.removeStaged(task); // left by a process that died while copying
      const fd = openSync(this.filename(task.id, "part"), F.O_RDONLY | (F.O_NOFOLLOW ?? 0));
      try {
        const st = fstatSync(fd);
        if (!st.isFile() || st.size !== task.size || await fileSha256(fd, { path: this.filename(task.id, "part"), ...identity(st) }) !== task.sha256) fail(422, "upload-checksum");
      } finally { closeSync(fd); }
      await this.checkTarget(task);
      this.stage(task);
    }
    let st;
    // The staging copy vanished and the target is not it: what happened is unknown, so nothing is published again.
    try { st = lstatSync(task.publishTemp); } catch (e) { if (e.code === "ENOENT") fail(409, "upload-target-changed"); throw e; }
    if (!sameFile(st, task.publishedIdentity) || !isStillAt(task.publishTemp, st)) fail(409, "upload-workspace-changed");
    const verified = openSync(task.publishTemp, F.O_RDONLY | (F.O_NOFOLLOW ?? 0));
    try {
      const current = fstatSync(verified);
      if (!sameFile(current, st) || current.size !== task.size || await fileSha256(verified, { path: task.publishTemp, ...identity(current) }) !== task.sha256) fail(422, "upload-checksum");
    } finally { closeSync(verified); }
    await this.checkTarget(task);
    if (!sameVersion(task.originalTarget, targetVersion(task.target))) fail(409, "upload-target-changed");
    renameSync(task.publishTemp, task.target); // Same-directory atomic publication: no partial final file.
    this.afterPublish?.();
    return this.view(await this.complete(task));
  }
  /** Nothing is left in the workspace after a commit that certainly did not publish. */
  abandon(task, error) {
    if (task.state === "committed") return;
    // A "committing" record whose staging copy is gone may have been published: recover() decides, later.
    if (this.removeStaged(task) || task.state === "uploading") {
      task.state = "uploading"; delete task.publishTemp; delete task.publishedIdentity;
    }
    if (PERMANENT.has(error.code)) task.failed = error.code;
    try { this.save(task); } catch { /* The original failure is the one to report. */ }
  }
  async commit(id, owner) {
    return this.locked(id, async () => {
      const task = this.load(id); this.authorize(task, owner);
      try {
        const current = await this.recover(task);
        return current.state === "committed" ? this.view(current) : await this.publish(current);
      } catch (e) { this.abandon(task, e); throw e; }
    });
  }
  /**
   * Gives an upload up. Idempotent. A published file is never touched: its receipt is answered (and from then
   * on is the first to make room). "unknown" = publication may or may not have happened.
   */
  async cancel(id, owner) {
    return this.locked(id, async () => {
      let task;
      try { task = this.load(id); }
      catch (e) { if (e.code === "upload-not-found") return { ok: true, id, state: "cancelled" }; throw e; }
      this.owns(task, owner);
      try { await this.recover(task); } catch { /* A changed workspace does not prevent giving up. */ }
      if (task.state === "committed") {
        task.released = true; this.save(task);
        return this.view(task);
      }
      const unknown = !this.removeStaged(task) && task.state === "committing";
      task.state = "uploading"; delete task.publishTemp; // already dealt with
      this.discard(task);
      return { ok: true, id, state: unknown ? "unknown" : "cancelled" };
    });
  }
}

/**
 * The workspace of a session, live or dormant (after a restart no agent is running until the user speaks, and
 * an interrupted upload must still resume). Looking does not wake the session. Listing the stored sessions is
 * not free, so a dormant answer is kept for a minute.
 */
function sessionWorkspace(ctx) {
  const dormant = new Map();
  return async sessionId => {
    const live = ctx.get("agents")?.get(sessionId)?.session ?? ctx.get("sessions")?.get(sessionId);
    if (live) return live.header?.cwd;
    const known = dormant.get(sessionId);
    if (known && Date.now() - known.at < DORMANT_CWD_MS) return known.cwd;
    const records = await ctx.get("sessionQuery")?.listSessions?.(AbortSignal.timeout(10_000));
    const found = records?.find(r => r?.header?.id === sessionId);
    if (!found) fail(404, "session-not-found");
    if (dormant.size >= 64) dormant.clear();
    dormant.set(sessionId, { cwd: found.header.cwd, at: Date.now() });
    return found.header.cwd;
  };
}

export function createResumableUploads(ctx, stateDir) {
  const uploads = new ResumableUploads({
    dir: join(stateDir, "uploads"),
    workspace: sessionWorkspace(ctx),
  });
  ctx.effect(() => () => uploads.dispose());
  return uploads;
}

/** Runs behind the existing auth/origin gates. Token clients also need the upload's private capability. */
export async function handleResumableUpload(deps, req, res, url, rest, method) {
  if (rest !== "/files/uploads" && !rest.startsWith("/files/uploads/")) return false;
  const { uploads, relayPeerOf, readJson } = deps;
  try {
    const principal = relayPeerOf(req) ?? "token";
    const owner = uploads.owner(req.headers["x-dsh-upload-key"], principal);
    let result;
    if (rest === "/files/uploads") {
      if (method !== "POST") fail(405, "method-not-allowed");
      const body = await readJson(req, res, 4096);
      if (body === undefined) return true;
      result = await uploads.create(body, owner, uploads.quotaOwner(principal));
    } else {
      const match = /^\/files\/uploads\/([a-f0-9]{32})(\/commit)?$/.exec(rest);
      if (!match) fail(404, "not-found");
      const [, id, commit] = match;
      if (commit) {
        if (method !== "POST") fail(405, "method-not-allowed");
        result = await uploads.commit(id, owner);
      } else if (method === "GET") result = await uploads.status(id, owner);
      else if (method === "DELETE") result = await uploads.cancel(id, owner);
      else if (method === "PUT") {
        // Validate ownership before accepting a potentially large body.
        await uploads.status(id, owner);
        const raw = url.searchParams.get("offset");
        if (raw === null || !/^(0|[1-9][0-9]*)$/.test(raw)) fail(400, "bad-upload-offset");
        const body = await readUploadChunk(req, uploads.limits.chunkBytes);
        result = await uploads.chunk(id, owner, Number(raw), body, req.headers["x-dsh-sha256"]);
      } else fail(405, "method-not-allowed");
    }
    if (!res.destroyed && !res.writableEnded) sendJson(res, 200, result);
  } catch (e) {
    if (!res.destroyed && !res.writableEnded) sendError(res, e.status ?? 503, e.code && e.status ? e.code : "upload-storage-unavailable");
  }
  return true;
}
