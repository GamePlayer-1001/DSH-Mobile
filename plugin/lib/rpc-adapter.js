/**
 * 手机 API → 内核 RPC 的端点改名 / 载荷适配表，以及 RPC 失败到 HTTP 错误三元组的统一映射。
 * 从 lib/index.js 原样拆出（行为不变）。
 */
import { randomUUID } from "node:crypto";
import { redactPathText } from "./api-helpers.js";

// v3.1.2(适配 DSH 0.1.2-rc.1)——内核 RPC 契约变化：
// ① 端点命名 namespace.method → namespace/method（session.models → session/modelCatalog、
//    session.history → session/control、goal.create → goals/create、subagent.* → subagents.*）；
// ② 载荷按新参数形态适配（单 request 包装 / 多参数平铺 / 零参数，见网关 typert 定义）；
// ③ 桌面 2.0.5 起 /api HTTP 通道被浏览器访问门禁+会话 Cookie 鉴权关闭（插件 fetch 必 403），
//    统一改走进程内 ctx.typertGateway.invokeRpc（@Remote 网关，与宿主同域直通服务层）。
//    旧宿主（无网关 / 接口未迁移）保留原 HTTP /api 降级路径（载荷保持旧契约不适配）。
// v3.1.5（PR #11 P0）：goal/subagent 的命名空间在内核注册表里是**复数**且参数是命名 wire 字段。
// 网关按 `<namespace>/<method>` 严格查表并在 assertExactArguments 里逐字段比对
// （@deepseek-ai/dsh-api-gateway/lib/index.js:738-762、1040-1051：endpoint 缺失报
// gateway/invocation-unavailable、字段不符报 gateway/arguments-invalid），
// 旧值 "subagent/list"、"subagent/interrupt"（单数命名空间 + 错方法名）与 goal/* 必然失败 →
// 手机「子代理」「目标」面板恒报错。注册表事实（dsh-api-remotes/lib/client.js）：
// subagents/list(parentSessionId)、subagents/interruptByParent(childSessionId,parentSessionId,mode)、
// goals/create(agentId,request{objective,maxGoalRounds?})、goals/{pause,resume,complete}(agentId,ref{id,revision})。
// mode 在内核里是 z.literal("continuable")，故缺省即该唯一合法值。
// T-02: DSH 0.2.1-rc.2 replaced interruptByParent(childSessionId, parentSessionId, mode) with
// interruptByUser(childSessionId) (upgrade guide v0.2.1-rc.2/subagent-user-controls); hosts from
// 0.2.2-rc.2 on have only the new one. "subagent.interrupt" now names the new endpoint and
// "subagent.interruptByParent" the old one, which /subagents/interrupt tries only when the host
// reports the new endpoint as missing (isEndpointUnavailable).
const goalRefArgs = (p) => ({ agentId: p.sessionId, ref: p.ref });
export const RPC_ENDPOINT_RENAMES = {
	"session.models": "session/modelCatalog",
	"session.history": "session/control",
	"subagent.list": "subagents/list",
	"subagent.interrupt": "subagents/interruptByUser",
	"subagent.interruptByParent": "subagents/interruptByParent",
	"goal.create": "goals/create",
	"goal.pause": "goals/pause",
	"goal.resume": "goals/resume",
	"goal.complete": "goals/complete",
};
export const RPC_PAYLOAD_ADAPTER = {
	"session.prompt": (p) => ({ request: { requestId: randomUUID(), sessionId: p.sessionId, mode: p.mode, content: p.content } }),
	"session.attachment": (p) => ({ request: p }),
	"session.updateQueue": (p) => ({ request: p }),
	"session.selectModel": (p) => ({ request: p }),
	"session.cancel": (p) => ({ request: p }),
	"session.fork": (p) => ({ request: p }),
	"session.rename": (p) => ({ request: p }),
	"session.models": () => ({}),
	"session.history": () => ({}),
	"session.control": () => ({}),
	"workspace.archiveSession": (p) => ({ request: p }),
	"settings.update": (p) => ({ ns: p.ns, patch: p.patch, ...(p.expectedRevision === undefined ? {} : { expectedRevision: p.expectedRevision }) }),
	"subagent.list": (p) => ({ parentSessionId: p.parentSessionId }),
	"subagent.interrupt": (p) => ({ childSessionId: p.childSessionId }),
	"subagent.interruptByParent": (p) => ({ childSessionId: p.childSessionId, parentSessionId: p.parentSessionId, mode: p.mode ?? "continuable" }),
	"goal.create": (p) => ({ agentId: p.sessionId, request: { objective: p.objective, ...(p.maxGoalRounds === undefined ? {} : { maxGoalRounds: p.maxGoalRounds }) } }),
	"goal.pause": goalRefArgs,
	"goal.resume": goalRefArgs,
	"goal.complete": goalRefArgs,
};
/**
 * Gateway error codes that mean "this host has no such endpoint" (as opposed to a failed call):
 * an unknown endpoint, a withdrawn definition, or a service without the method. Only these may
 * trigger a fallback to an older endpoint; any other failure is the real answer.
 */
const ENDPOINT_UNAVAILABLE_CODES = new Set([
	"gateway/invocation-unavailable",
	"gateway/definition-unavailable",
	"gateway/method-unavailable",
]);
export const isEndpointUnavailable = (err) => ENDPOINT_UNAVAILABLE_CODES.has(err?.code);

// 流式端点：只取首帧（如 session/control 基线流），unary invoke 会被网关拒绝
export const RPC_STREAM_METHODS = new Set(["session.control"]);
/** v3.1.2：session/control（baseline）中取某会话的投影值（modelSelection/imageLimits 等）。 */
export const projectionOf = (control, sessionId) =>
	control?.type === "baseline" ? control.value?.projections?.[sessionId]?.values : undefined;

// Phase 1(S3)：apiRpc 失败统一映射——传输层 502、超时/中止 504、内核错误透传 status（默认 400），
// 错误码兜底 fallbackCode。返回 [status, code, message] 元组，展开进 error()：
//   error(res, ...rpcError(err, "xxx-failed")) → { error: code, detail: message }
// v2.8.2 修复：调用展开 f(...obj) 走迭代器协议，要求 obj 为 iterable——普通对象字面量与
// Object.create(null) 均非 iterable，会抛 "Spread syntax requires ...iterable[Symbol.iterator]"：
// 2.8.1 起全部 11 处 API 错误路径因此退化为 HTTP 500 { error: "internal" }，真实 status/code/detail
// 全部丢失（该 TypeError 上抛到 handleApi 外层 catch）。数组是唯一同时满足展开与三元组表达的形态。
// code 仅接受非空 string：内核自定义错误码是文档字符串（queue-item-not-found 等），
// DOMException.code 等数字码不在契约内 → 落 fallbackCode（行为收窄，见 docs 契约）。
export const rpcError = (err, fallbackCode) => {
	const rawCode = typeof err?.code === "string" && err.code !== "" ? err.code : fallbackCode;
	const code = rawCode === "session/not-found" ? "session-not-found" : rawCode;
	const status = code === "session-not-found"
		? 404
		: err?.status === 502
			? 502
			: err?.name === "TimeoutError" || err?.name === "AbortError"
				? 504
				: err?.status ?? 400;
	// v3.1.5 S7：内核错误原文只进日志；回客户端的 detail 一律脱敏（宿主 message 常带
	// 会话/工作区/设置文件绝对路径）。这里覆盖全部 rpcError 调用点。
	let message;
	try {
		message = redactPathText(err?.message ?? String(err));
	} catch {
		message = String(fallbackCode);
	}
	return [status, code, message];
};
