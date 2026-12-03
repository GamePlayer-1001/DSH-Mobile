/**
 * HTTP routes: backup export and restore.
 *
 * Moved verbatim out of handleApi in lib/index.js (T-53). `deps` is the plugin's live state (see
 * routeDeps in lib/index.js). A request that is not one of these sets miss.now and returns NOT_HANDLED, so
 * handleApi goes on (see runRouteGroups in ./route-groups.js).
 */
import { MAX_RESTORE_BODY_BYTES, applyRestore, buildBackup, decryptBackup, encryptBackup, isEncryptedBackup, passphraseProblem, planRestore } from "../backup.js";
import { readBody, sendError, sendJson } from "../http-util.js";
import { NOT_HANDLED } from "./route-groups.js";

export async function handleBackupRoutes(deps, req, res, url, rest, method, miss) {
	const {
		assistantPrefs, error, getMemoryStore, personaCards, readJson,
	} = deps;
	// 备份 / 恢复 / 预演恢复（v3.4.0，P1-16）。
	//
	// 两条语义要分清：
	//   POST /api/backup/restore?dryRun=1  只算计划、不写库 —— 用户先看清会写什么
	//   POST /api/backup/restore           执行同一份计划
	// 预演与真恢复共用 `planRestore()`（lib/backup.js），否则预演会说"将恢复 42 条"
	// 而实际只写进 40 条，那就成了一句安慰话。
	if (rest === "/backup") {
		// GET：明文备份。POST {passphrase}：同一份备份，用口令加密（T-63，可选）。
		// 口令放在请求体里，不放 URL：URL 会进日志与历史记录。
		let passphrase;
		let handoff;
		if (method === "POST") {
			const body = await readJson(req, res);
			if (body === undefined) return;
			passphrase = body?.passphrase;
			handoff = body?.handoff; // T-103
			const problem = passphraseProblem(passphrase); // A-16: 15+ characters, not an obvious one
			if (problem) return error(res, 400, "weak-passphrase", problem);
		} else if (method !== "GET" && method !== "HEAD") {
			sendError(res, 405, "method-not-allowed");
			return;
		}
		// 「记忆没开」与「库打不开」必须分开：前者是用户的设置，后者是故障。
		// 都回 null 的话，备份会在故障时静默产出一份**不含记忆**的文件，
		// 用户存下来还以为是完整备份——比直接报错坏得多。
		let store = null;
		try {
			store = getMemoryStore();
		} catch (err) {
			return error(
				res,
				503,
				"memory-unavailable",
				`记忆库打不开，无法生成完整备份：${err?.message ?? err}`,
			);
		}
		const backup = buildBackup({
			// 记忆没开（null）时仍可备份人格：两块独立，不该因为一个没开就整份不给。
			store,
			prefs: assistantPrefs,
			handoff,
			personaCards: personaCards?.imported?.(),
		});
		sendJson(res, 200, passphrase === undefined ? backup : await encryptBackup(backup, passphrase));
		return;
	}
	if (rest === "/backup/restore") {
		if (method !== "POST") {
			sendError(res, 405, "method-not-allowed");
			return;
		}
		// T-55 (E5): its own 32 MiB limit (the default is 64 KiB), and "too large" is told apart
		// from "not JSON". The 413 goes out at once, before the body is read (declared length) or
		// as soon as it overflows (streamed). It is sent keep-alive on purpose: Node then discards
		// the rest of the upload itself and the client reads the 413. With `connection: close`
		// the socket shuts while the client is still sending and it sees EPIPE/ECONNRESET instead
		// (measured: 3 of 8 runs with close, 0 of 8 with keep-alive, for a 100 MiB upload).
		const tooLarge = () =>
			sendJson(
				res,
				413,
				{ error: "payload-too-large", detail: "备份文件超过 32 MiB 上限 / the backup is larger than the 32 MiB limit" },
				{ connection: "keep-alive" },
			);
		const declaredLength = Number(req.headers["content-length"]);
		if (Number.isFinite(declaredLength) && declaredLength > MAX_RESTORE_BODY_BYTES) return tooLarge();
		let raw;
		try {
			raw = await readBody(req, MAX_RESTORE_BODY_BYTES);
		} catch (err) {
			if (err?.status === 413) return tooLarge();
			return error(res, 400, "bad-request", "请求体读取失败 / the request body could not be read");
		}
		let payload;
		try {
			payload = JSON.parse(raw);
		} catch {
			return error(res, 400, "bad-request", "请求体不是合法 JSON");
		}
		// T-63: a backup with a passphrase. The body is either `{ passphrase, backup }` or the
		// encrypted file itself with the passphrase in `x-backup-passphrase`.
		let passphrase = req.headers["x-backup-passphrase"];
		if (payload && typeof payload === "object" && payload.format === undefined && payload.backup !== undefined) {
			passphrase = payload.passphrase ?? passphrase;
			payload = payload.backup;
		}
		if (isEncryptedBackup(payload)) {
			try {
				payload = await decryptBackup(payload, typeof passphrase === "string" ? passphrase : undefined);
			} catch (err) {
				return error(res, 400, err?.code ?? "bad-backup", err?.message ?? "备份解不开");
			}
		} else if (typeof passphrase === "string" && passphrase !== "") {
			// A-41: a passphrase was given but the file is plain: not the file the user meant to restore.
			return error(res, 400, "not-encrypted", "这份备份没有设口令，和输入的口令对不上 / this backup is not protected by a passphrase; check that it is the right file");
		}
		const dryRun = url.searchParams.get("dryRun") === "1";
		// 恢复要写记忆与人格，两者都可能没开：分别取值，别让一个缺失把整次恢复否掉。
		let store = null;
		try {
			store = getMemoryStore();
		} catch (err) {
			// 库打不开时明确拒绝，而不是"恢复成功但什么都没写"。
			return error(res, 503, "memory-unavailable", `记忆库打不开：${err?.message ?? err}`);
		}
		if (dryRun) {
			const plan = planRestore(payload, { store, prefs: assistantPrefs, personaCards });
			if (!plan.ok) {
				return error(res, 400, "bad-backup", plan.error ?? "备份不合法");
			}
			// 预览里不回传 text 原文：它是用户隐私，且这一页只需要计数与原因。
			sendJson(res, 200, {
				ok: true,
				dryRun: true,
				backupVersion: plan.backupVersion,
				createdAt: plan.createdAt,
				counts: plan.counts,
				skipped: plan.skipped.slice(0, 50),
				assistant: plan.assistant,
				...(plan.handoff ? { handoff: plan.handoff } : {}),
				...(plan.personaCards ? { personaCards: plan.personaCards.length } : {}),
			});
			return;
		}
		const result = applyRestore(payload, { store, prefs: assistantPrefs, personaCards });
		if (!result.ok) {
			return error(res, 400, "bad-backup", result.error ?? "备份不合法");
		}
		sendJson(res, 200, { ok: true, ...result });
		return;
	}
	miss.now = true;
	return NOT_HANDLED;
}
