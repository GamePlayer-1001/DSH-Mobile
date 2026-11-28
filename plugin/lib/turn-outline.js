/**
 * 会话轮次大纲与事件详情读取的有界执行：冷折叠串行队列、截止时间竞速、体积截断、错误归类。
 * 从 lib/index.js 原样拆出（行为不变）。
 */
/**
 * 对话时间线能力：摘要仍是列表/实时更新的轻量表示，完整事件通过
 * /event-detail 按需读取。未知事件也保留，不能因为 App 尚未认识它就静默丢弃。
 */
export const EVENT_DETAIL_MAX_BYTES = 8 * 1024 * 1024;

/** DSH 0.1.5-rc.x 核心缺陷（seeded 会话前缀校验）的精确错误串——**模块级唯一定义**：
 *  `classifyEventDetailReadError` 与 activate 内的休眠会话分类／配置恢复共用同一份；
 *  此前 activate 作用域另有一份重复字面量互相遮蔽，两处必须同步修改才不会失配。 */
export const SEEDED_PREFIX_ERROR_MESSAGE = "seeded session constructor seed must equal its inherited prefix";

/** `/event-detail` 对外只暴露稳定错误语义；原始异常仅写服务端日志。 */
export function classifyEventDetailReadError(err) {
	const chain = [];
	for (let current = err, depth = 0; current && depth < 6; current = current.cause, depth++) chain.push(current);
	const codes = new Set(chain.map((item) => item?.code).filter((code) => typeof code === "string"));
	const messages = chain.map((item) => String(item?.message ?? item ?? ""));
	// 有界等待超时：必须与"读取失败"分开（issue #25 两类原因给用户的说法不同）。
	// 宿主可能把 `AbortSignal.timeout` 的 reason 包进 SessionQueryError.cause，
	// 所以按整条 cause 链判断，而不是只看最外层。
	if (codes.has("ABORT_ERR") || chain.some((item) => item?.name === "TimeoutError" || item?.name === "AbortError")) {
		return { timeout: true };
	}
	if (codes.has("SESSION_QUERY_SESSION_NOT_FOUND") || codes.has("session-not-found")) {
		return { status: 404, code: "session-not-found", detail: "会话不存在" };
	}
	if (codes.has("SESSION_QUERY_CORRUPT_SESSION") || codes.has("session-corrupt")) {
		return { status: 500, code: "session-corrupt", detail: "会话数据损坏" };
	}
	if (messages.some((message) => message.includes(SEEDED_PREFIX_ERROR_MESSAGE))) {
		return { seeded: true };
	}
	return { status: 500, code: "event-read-failed", detail: "事件详情读取失败" };
}

/**
 * 轮次大纲能力（issue #25 二期）：插件把宿主的 `turnOutline` 投影透出为移动端契约，
 * 使刻度轨能画出「整个会话的全部轮次」，而不是只有已加载窗口。
 */
const TURN_OUTLINE_CAPABILITIES = {
	version: 1,
	supported: true,
	/** 未加载轮次可跳转（App 以短淡刻度区分）。 */
	unloaded: true,
	/** 超过体积上限时按体积截断并显式标记，绝不静默截断。 */
	truncated: true,
};

/** 宿主未挂载该投影时的能力声明：必须与"可用"区分，App 据此退回一期行为。 */
const TURN_OUTLINE_CAPABILITY_MISSING = { version: 1, supported: false };

/**
 * 冷折叠有界等待上限（issue #25 性能前置实测，2026-10-09）：单会话最坏实测 1.8 s
 * （证据见 reports/25-cold-fold-20261009.md），并发时单会话仍 ≤1.8 s；5 s ≈3× 余量。
 * 代价几乎全在「全量读日志」，折叠只占 0.4%–1.3%，所以限的是读而不是折。
 */
export const TURN_OUTLINE_TIMEOUT_MS = 5000;

/**
 * 大纲整值下发的体积上限（同一实测）：全网最大 77 KB / 288 轮、p99 29.5 KB、p50 220 B；
 * 256 KB ≈3× 余量，正常会话永不触发。按**体积**而不是轮数截断——12 轮的会话也可能只有 3 KB。
 */
const TURN_OUTLINE_MAX_BYTES = 256 * 1024;

/**
 * 有界执行槽的队列上限（issue #25 评审 P1）：冷折叠并发 1，但**队列必须有界**——
 * 否则多会话/重试会把 Promise 无限追加下去，等待时间任意增长。
 * 队列满时立刻返回明确降级（`turn-outline-busy`），而不是继续排队。
 */
const TURN_OUTLINE_QUEUE_MAX = 8;

/**
 * 轮次大纲冷折叠的有界执行槽（并发 1 + 队列上限 + 任务级取消）。
 *
 * - `run(task, { signal })`：并发 1 串行执行；队列满立刻拒绝（`TURN_OUTLINE_BUSY`）；
 * - 任务**执行前**检查 `signal`：排队期间就已超时（或客户端已断开）的任务出队即被
 *   拒绝，不占用执行槽——截止时间因此覆盖排队时间，而不只是执行时间；
 * - 真正开始执行的观察不会被强行打断（同步折叠不可中断），它会继续占住执行槽直到
 *   结束，调用方负责在拿到迟到 lease 时 dispose，避免并发突破或 pin 泄漏。
 * @param {{maxQueue?: number}} [options]
 */
export function createTurnOutlineQueue({ maxQueue = TURN_OUTLINE_QUEUE_MAX } = {}) {
	const waiting = [];
	let running = false;
	const pump = () => {
		if (running) return;
		const entry = waiting.shift();
		if (entry === undefined) return;
		running = true;
		Promise.resolve()
			.then(() => {
				entry.signal?.throwIfAborted();
				return entry.task();
			})
			.then(entry.resolve, entry.reject)
			.finally(() => {
				running = false;
				pump();
			});
	};
	return {
		run(task, options = {}) {
			return new Promise((resolve, reject) => {
				// 预取消 signal：在容量判断**之前**就拒。否则它会白占一个队列条目
				// （甚至把后面的活请求挤成 busy），直到执行槽空出才被丢掉。
				if (options.signal?.aborted) {
					reject(options.signal.reason ?? Object.assign(new Error("aborted before queueing"), { name: "AbortError" }));
					return;
				}
				if (waiting.length >= maxQueue) {
					reject(Object.assign(new Error("turn outline queue is full"), { code: "TURN_OUTLINE_BUSY" }));
					return;
				}
				const entry = { task, resolve, reject, signal: options.signal };
				// 排队期间截止时间到达（或客户端断开）→ **立即**出队并拒绝，
				// 不等执行槽空出：否则 App 已经超时放弃，服务端还在替它排队。
				const onAbort = () => {
					const index = waiting.indexOf(entry);
					if (index < 0) return;
					waiting.splice(index, 1);
					reject(entry.signal?.reason ?? Object.assign(new Error("aborted while queued"), { name: "AbortError" }));
				};
				entry.signal?.addEventListener?.("abort", onAbort, { once: true });
				waiting.push(entry);
				pump();
			});
		},
		get pending() {
			return waiting.length;
		},
		get busy() {
			return running;
		},
	};
}

/**
 * 有界等待：把"响应"与"真正的工作"分开（issue #25 第二轮评审 P1）。
 *
 * - 截止时间/取消到达 → 立刻返回 `{ status: "timedOut" }`，**不取消**底层 `work`：
 *   它（以及它占的执行槽）会继续到真正结束，所以并发 1 不会被 Promise.race 打破；
 * - 底层的迟到结果不再回写成功：它交给 `onLate(value)`（调用方用来 dispose 迟到 lease）；
 * - 截止时间从调用方传入的 signal 或 `deadlineMs` 起算，两者取先到者。
 * @template T
 * @param {Promise<T>} work 真正的工作。
 * @param {{deadlineMs: number, signal?: AbortSignal, onLate?: (value: T) => void}} options
 * @returns {Promise<{status: "settled", value: T} | {status: "failed", error: unknown} | {status: "timedOut"}>}
 */
export function raceWithDeadline(work, { deadlineMs, signal, onLate }) {
	let late = false;
	/** @type {ReturnType<typeof setTimeout> | null} */
	let timer = null;
	/** 截止时间到达时置位并结束竞速（在下面的 executor 内赋值）。 */
	let fire = null;
	/** 具名 abort handler：竞速结束后必须能移除（第三轮评审 P3）。 */
	const onAbort = () => {
		fire?.();
	};
	const settled = Promise.resolve(work).then(
		(value) => {
			if (late) {
				try {
					onLate?.(value);
				} catch {
					/* 迟到处理失败不影响响应 */
				}
				return null;
			}
			return { status: "settled", value };
		},
		(error) => (late ? null : { status: "failed", error }),
	);
	const deadline = new Promise((resolve) => {
		// `late` 必须在**同步**路径上置位：否则"截止刚触发、work 恰好同刻 settle"
		// 的窗口里会把迟到结果当成正常结果回写。
		fire = () => {
			if (late) return;
			late = true;
			resolve({ status: "timedOut" });
		};
		timer = setTimeout(fire, deadlineMs);
		if (signal?.aborted) {
			fire();
			return;
		}
		signal?.addEventListener?.("abort", onAbort, { once: true });
	});
	// 竞速结束后**必须清理**定时器与监听器（第三轮评审 P3）：短命调用/测试进程不该
	// 为了一个已经不需要的截止时间继续等下去，signal 上也不该留下无用 listener。
	// 注意：清理的是"响应侧"的资源，底层 work 的迟到处理仍然保留（见 onLate）。
	return Promise.race([settled, deadline]).finally(() => {
		if (timer !== null) {
			clearTimeout(timer);
			timer = null;
		}
		try {
			signal?.removeEventListener?.("abort", onAbort);
		} catch {
			/* 移除失败不影响结果 */
		}
	});
}

/**
 * 轮次大纲能力探测：**只有真的能拿到大纲才算支持**——
 * 投影服务存在但 `turnOutline` 单元未注册（宿主裁剪/降级）不算，观察接口缺失也不算。
 * `/bootstrap`、SSE hello 与端点必须使用同一判据，否则会出现"声明支持、端点却说能力缺失"
 * 的矛盾（issue #25 评审 P2）。注意这里判的是**全局单元是否注册**，
 * 与"某个会话的陈旧缓存行缺这个键"无关，后者不得被判成能力缺失。
 * @param {any} ctx 插件上下文。
 * @returns {typeof TURN_OUTLINE_CAPABILITIES | typeof TURN_OUTLINE_CAPABILITY_MISSING}
 */
export function turnOutlineCapabilityOf(ctx) {
	const registry = ctx.get("sessionProjections");
	const query = ctx.get("sessionQuery");
	const registered = registry?.registrations?.has?.("turnOutline") === true;
	const observable = typeof query?.observeSession === "function";
	return registered && observable ? TURN_OUTLINE_CAPABILITIES : TURN_OUTLINE_CAPABILITY_MISSING;
}

/**
 * 新端点专用的失败分类：在通用分类之上，**先**识别整条 cause 链里的 seeded 前缀缺陷。
 * 真实宿主的 `observeSession` 会把这个已知兼容缺陷包进
 * `SessionQueryError(code=SESSION_QUERY_CORRUPT_SESSION, cause=seeded Error)`，
 * 若按通用分类先判 corrupt，稳定降级契约就到不了（issue #25 评审 WARNING）。
 * 刻意不改动 `classifyEventDetailReadError` 本身，避免顺带改变 `/event-detail` 的既有约定。
 * @param {unknown} err
 */
export function classifyTurnOutlineReadError(err) {
	const classified = classifyEventDetailReadError(err);
	if (classified.timeout === true || classified.seeded === true) return classified;
	for (let current = err, depth = 0; current && depth < 6; current = current.cause, depth++) {
		const message = String(current?.message ?? "");
		if (message.includes(SEEDED_PREFIX_ERROR_MESSAGE)) return { seeded: true };
	}
	return classified;
}

/**
 * 按体积从**最新**往回截断轮次大纲，返回下发用的轮次数组与显式截断标记。
 * 至少保留 1 轮（单轮即超限也不能下发空数组——那会被 App 读成"没有轮次"）。
 * @param {unknown} turns 宿主投影值（轮次数组）。
 * @param {number} maxBytes 体积上限。
 * @returns {{turns: unknown[], truncated: boolean, dropped: number}}
 */
export function clampTurnOutline(turns, maxBytes = TURN_OUTLINE_MAX_BYTES) {
	const rows = Array.isArray(turns) ? turns : [];
	let total = 2; // "[]"
	let keep = 0;
	for (let index = rows.length - 1; index >= 0; index--) {
		let size;
		try {
			size = Buffer.byteLength(JSON.stringify(rows[index]) ?? "", "utf8") + 1;
		} catch {
			size = Number.POSITIVE_INFINITY;
		}
		if (keep > 0 && total + size > maxBytes) break;
		total += size;
		keep += 1;
	}
	const sliced = keep >= rows.length ? rows : rows.slice(rows.length - keep);
	return { turns: sliced, truncated: keep < rows.length, dropped: rows.length - keep };
}

/**
 * 把一个宿主投影快照映射为 `/turn-outline` 的稳定状态。三态用**显式状态字段**表达，
 * 空数组不得用来表示"没有轮次"（ADR 0017「按能力探测、显式报告」的同款应用）。
 * @param {unknown} snapshot 宿主观察面返回的 `{ asOfSeq, values }`。
 * @returns {{state: "capability-missing"|"empty"|"available", asOfSeq: number|null, turns: unknown[], truncated: boolean, dropped: number}}
 */
export function turnOutlineStateOf(snapshot) {
	const values = snapshot?.values;
	const present = typeof values === "object" && values !== null && Object.prototype.hasOwnProperty.call(values, "turnOutline");
	if (!present) {
		// 投影单元未注册（宿主没挂这份投影）：能力缺失，不是"这个会话没有轮次"。
		return { state: "capability-missing", asOfSeq: null, turns: [], truncated: false, dropped: 0 };
	}
	const raw = Array.isArray(values.turnOutline) ? values.turnOutline : [];
	const clamped = clampTurnOutline(raw);
	return {
		state: raw.length === 0 ? "empty" : "available",
		asOfSeq: Number.isSafeInteger(snapshot?.asOfSeq) ? snapshot.asOfSeq : null,
		...clamped,
	};
}
