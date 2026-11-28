/**
 * 会话按天轮换 + 新会话恢复指引（P1-17）。
 *
 * 借鉴的是 `dsh-bili-whale` 的「会话一天一换」：一天的上下文太长之后，模型会开始
 * 把上午的调试细节当成当前任务的约束，用户也要翻很久才找得到今天说的话。
 *
 * **但不自动切。** 自动新建会话会在用户正要接着说「刚才那个 bug」时把上下文断掉，
 * 那种体验比长会话糟糕得多。所以这里只做两件事：
 *   1. 判断「这个会话是不是跨天了、该建议开新的」——`rotationAdvice()`；
 *   2. 开新会话时给出「上次聊到…」的指引——`resumeBrief()`。
 * 切换由用户在界面上按下，插件不替他决定。
 *
 * 与记忆库的分工：记忆库存的是**长期事实**（他偏好短句、项目用 npm），
 * 这里的摘要只覆盖**这一条会话最近聊了什么**，用完即弃，不写库。
 * 两者的寿命不同，混在一起会让"三天前随口一句"变成"长期偏好"。
 */
import { localDayKey } from "./proactive.js";
import { blocksToText } from "./timeline.js";

/**
 * 本地日历日的键（`YYYY-MM-DD`）。
 *
 * 直接用 `proactive.js` 的 `localDayKey()`，不另写一份：两处"今天"的定义必须
 * 完全一致，否则主动消息的每日上限与这里的跨天判断会在零点附近出现分歧
 * （一个认为已经是新的一天，另一个还认为昨天）。
 */
export function dayKey(at) {
  const d = at instanceof Date ? at : new Date(at);
  if (Number.isNaN(d.getTime())) return "";
  return localDayKey(d);
}

/**
 * 判断一条会话是否该建议轮换。纯函数，不读盘不读库。
 *
 * 只在**真跨天**时建议，同一天内不管聊了多久都不建议——同一天的长会话是用户
 * 自己聊出来的，中途劝他换一个只会打断他。唯一额外的触发条件是「跨天且这一轮
 * 已经结束」，因为用户正在等回复时劝他换会话最没有意义。
 *
 * @param {object} e
 * @param {number} e.lastMessageAt 该会话最近一条消息的时间戳（毫秒）
 * @param {Date} [e.now]
 * @param {boolean} [e.busy] 该会话是否正在跑（跑着就不劝）
 * @returns {{shouldRotate: boolean, reason: string, idleDays: number}}
 */
export function rotationAdvice({ lastMessageAt, now = new Date(), busy = false } = {}) {
  const last = Number(lastMessageAt);
  // 没有时间戳（新会话、或旧版 App 没上报）时不建议：宁可少劝一次，
  // 也不要在一条刚建的会话上弹「要不要开新会话」。
  if (!Number.isFinite(last) || last <= 0) {
    return { shouldRotate: false, reason: "unknown-last-message", idleDays: 0 };
  }
  if (busy) return { shouldRotate: false, reason: "busy", idleDays: 0 };

  const lastDay = dayKey(new Date(last));
  const today = dayKey(now);
  if (!lastDay || !today) {
    return { shouldRotate: false, reason: "bad-clock", idleDays: 0 };
  }
  if (lastDay === today) {
    return { shouldRotate: false, reason: "same-day", idleDays: 0 };
  }

  // 用日历日之差而不是 24 小时差：晚上 11 点聊到凌晨 1 点只隔两小时，
  // 但用户确实跨了一天，新会话对他是「今天」的开始。
  const idleDays = Math.max(1, calendarDaysBetween(lastDay, today));
  return { shouldRotate: true, reason: "crossed-day", idleDays };
}

/** 两个 `YYYY-MM-DD` 之间隔了几个日历日。用 UTC 构造避免夏令时造成 23/25 小时。 */
function calendarDaysBetween(fromKey, toKey) {
  const [fy, fm, fd] = fromKey.split("-").map(Number);
  const [ty, tm, td] = toKey.split("-").map(Number);
  const a = Date.UTC(fy, fm - 1, fd);
  const b = Date.UTC(ty, tm - 1, td);
  return Math.round((b - a) / 86_400_000);
}

/** 单条摘要文本的上限。够说清「在做什么」，又不会把整段对话搬进新会话。 */
export const MAX_LINE_CHARS = 120;

/** 最多带几条最近的用户发言。3 条足够让用户认出「哦对，昨天在弄那个」。 */
export const MAX_LINES = 3;

/**
 * 从会话事件里挑出「上次聊到」的几条。
 *
 * **形状很关键**：`sessions.get(id).events` 给的是**原始内核事件**，文本在
 * `data.message.content` 的 blocks 里；而 `/api/history` 下发的是 `summarizeEvent()`
 * 之后的**摘要事件**，文本在 `data.text`。两者都能到这里（活动会话给原始、
 * 休眠会话经 `loadDormantSession` 也可能给原始），所以都要认。
 * 只认其一的话，真实会话会静默提取不到任何片段——空摘要看起来像"昨天没聊什么"。
 *
 * 只取**真人发言**：`message.source.kind === "user"`。系统注入（plugin /
 * agent-instructions / tool）不算「聊到」——它们是内核塞进去的指令，
 * 当成用户说的话会让摘要前言不搭后语。旧内核没有 `source` 时按真人处理。
 *
 * @param {object[]} events 会话事件（原始或已摘要的形状都接受）
 * @param {object} [opts]
 * @param {number} [opts.limit]
 * @returns {string[]} 由旧到新的几条用户发言（已截断、已去重）
 */
export function recentUserLines(events, { limit = MAX_LINES } = {}) {
  if (!Array.isArray(events)) return [];
  const lines = [];
  for (const ev of events) {
    if (ev?.type !== "user/message") continue;
    const data = ev.data;
    if (!data || typeof data !== "object") continue;
    // 原始事件的来源标记在 `data.message.source`，摘要事件在 `data.source`。
    const kind = data.message?.source?.kind ?? data.source?.kind;
    if (typeof kind === "string" && kind !== "" && kind !== "user") continue;

    const text = oneLine(textOf(data));
    if (!text) continue;
    // 同一条重复出现（重试、回放）时只留一次。
    if (lines.includes(text)) continue;
    lines.push(text);
    if (lines.length > limit) lines.shift();
  }
  return lines;
}

/**
 * 从一条 user/message 的 `data` 里取出文本。两种形状：
 *   - 原始：`data.message.content` 是 blocks 数组 → 用 `blocksToText`
 *   - 摘要：`data.text` 已是字符串
 * 其它情况返回空串（宁可少一条，也不要 `[object Object]` 进摘要）。
 */
function textOf(data) {
  if (typeof data.text === "string") return data.text;
  const content = data.message?.content;
  if (Array.isArray(content)) return blocksToText(content, { imagePlaceholder: false });
  return "";
}

/** 压成一行、去空白、截断。摘要里出现换行会让「上次聊到」变成一大段。 */
function oneLine(raw) {
  if (typeof raw !== "string") return "";
  const flat = raw.replace(/\s+/g, " ").trim();
  if (flat === "") return "";
  return flat.length > MAX_LINE_CHARS ? `${flat.slice(0, MAX_LINE_CHARS)}…` : flat;
}

/**
 * 生成新会话开头的「上次聊到…」。
 *
 * 返回的是一段**给模型看**的文本，插在新会话的第一条消息前面。它的措辞要满足两点：
 *   - 明确这是**以前**的上下文，不是用户这次的要求；
 *   - 明确可能与当前冲突、以当前为准——否则模型会拿昨天的结论硬套今天的事。
 *
 * @param {object} e
 * @param {string[]} [e.lines] `recentUserLines()` 的结果
 * @param {number} [e.idleDays] 隔了几天
 * @param {string} [e.sessionTitle] 旧会话标题（有就用，帮用户确认是哪条）
 * @returns {string} 没有可用内容时返回空串
 */
export function resumeBrief({ lines = [], idleDays = 1, sessionTitle = "" } = {}) {
  const usable = (Array.isArray(lines) ? lines : []).filter(
    (l) => typeof l === "string" && l.trim() !== "",
  );
  if (usable.length === 0) return "";

  const when =
    idleDays <= 1 ? "上一次" : idleDays < 7 ? `${idleDays} 天前` : `${idleDays} 天前`;
  const title =
    typeof sessionTitle === "string" && sessionTitle.trim() !== ""
      ? `（会话「${oneLine(sessionTitle)}」）`
      : "";

  return [
    `【以下是${when}那次对话的结尾片段${title}，供你了解上下文】`,
    ...usable.map((l) => `- ${l}`),
    "【那是过去的情况，可能与现在不同；与本次对话冲突时以本次为准】",
  ].join("\n");
}

/**
 * 一次算完「该不该劝换」+「换了之后带什么」。
 *
 * @param {object} e
 * @param {object[]} e.events
 * @param {number} e.lastMessageAt
 * @param {Date} [e.now]
 * @param {boolean} [e.busy]
 * @param {string} [e.sessionTitle]
 */
export function buildRotation({ events, lastMessageAt, now = new Date(), busy = false, sessionTitle = "" }) {
  const advice = rotationAdvice({ lastMessageAt, now, busy });
  const lines = recentUserLines(events);
  return {
    ...advice,
    lines,
    // 建议轮换但没有可带的片段时，resumeBrief 返回空串——那就单纯开个新会话，
    // 不要塞一段「上次聊到：（空）」进去。
    brief: advice.shouldRotate ? resumeBrief({ lines, idleDays: advice.idleDays, sessionTitle }) : "",
  };
}
