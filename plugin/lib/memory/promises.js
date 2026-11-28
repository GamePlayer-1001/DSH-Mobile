/**
 * T-50: follow-ups the agent said it would do ("I'll re-run the benchmark tomorrow morning", "我明天上午再看一下
 * CI"), picked out of the agent's last reply of a turn and kept as `kind: "promise"` memories with a due time.
 *
 * Rules, not a model call, for the same reasons as extract.js: predictable, testable, free. And conservative:
 * a sentence counts only when it has BOTH a first-person commitment and a time that is later than this turn
 * (tomorrow, a weekday, tonight, in N hours/days, end of day). "I'll now run the tests" has no such time and is
 * just the agent narrating the turn; recording it would fill the list with things already done.
 *
 * Times are this PC's local time: the plugin and the agent run here, and "tomorrow" means the user's tomorrow.
 */

const MAX_TEXT = 200;
const MAX_PER_TURN = 2;

/** First-person commitment. */
const COMMIT_ZH = /(?:我(?:会|将|稍后|回头|之后|再|来|明天|明早|今晚|今天|下午|晚点|下周|下个?星期|周[一二三四五六日天])|稍后我|回头我|晚点我)/;
const COMMIT_EN = /\b(?:I'll|I will|I'm going to|I am going to|I can (?:check|look|follow up)|I'll be back)\b/i;

/** Sentences that only look like promises. */
const NOT_A_PROMISE = /(?:如果|要是|假如|是否|要不要|需要我|\bif\b|\bwould you\b|\bshould I\b|\bdo you want\b|\?|？)/i;

const WEEKDAYS_ZH = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 日: 0, 天: 0 };
const WEEKDAYS_EN = { monday: 1, tuesday: 2, wednesday: 3, thursday: 4, friday: 5, saturday: 6, sunday: 0 };

function at(base, dayOffset, hour, minute = 0) {
  const d = new Date(base.getFullYear(), base.getMonth(), base.getDate() + dayOffset, hour, minute, 0, 0);
  return d.getTime();
}

/** Hour of day from a part-of-day word, or the default. */
function hourOf(text, fallback) {
  if (/(?:下午|afternoon)/i.test(text)) return 15;
  if (/(?:上午|早上|早晨|morning)/i.test(text)) return 9;
  if (/(?:中午|\bnoon\b|\blunch)/i.test(text)) return 12;
  if (/(?:晚上|今晚|tonight|evening)/i.test(text)) return 20;
  return fallback;
}

/** Days until the next `weekday` (0–6); today counts as a week away. `nextWeek` forces the week after this one. */
function daysUntil(base, weekday, nextWeek) {
  let diff = (weekday - base.getDay() + 7) % 7;
  if (diff === 0) diff = 7;
  if (nextWeek && diff <= 7 - ((base.getDay() + 6) % 7) - 1) diff += 7;
  return diff;
}

/**
 * The due time a sentence names, in ms, or null when it names no time later than now.
 * @param {string} text
 * @param {Date} now
 */
export function dueTimeOf(text, now = new Date()) {
  const t = String(text ?? "");
  let m;
  if ((m = /(\d{1,3})\s*(?:个)?\s*(小时|hours?|hrs?)/i.exec(t)) && /(?:后|之后|以后|内|\bin\b|\bwithin\b)/i.test(t)) {
    const h = Number(m[1]);
    if (h >= 1 && h <= 72) return now.getTime() + h * 3_600_000;
  }
  if ((m = /(\d{1,2})\s*(天|days?)/i.exec(t)) && /(?:后|之后|以后|内|\bin\b|\bwithin\b)/i.test(t)) {
    const d = Number(m[1]);
    if (d >= 1 && d <= 30) return at(now, d, hourOf(t, 9));
  }
  if (/(?:后天|day after tomorrow)/i.test(t)) return at(now, 2, hourOf(t, 9));
  if (/(?:明天|明早|明晚|tomorrow)/i.test(t)) return at(now, 1, /明早/.test(t) ? 9 : /明晚/.test(t) ? 20 : hourOf(t, 9));
  if ((m = /(下个?)?(?:周|星期|礼拜)([一二三四五六日天])/.exec(t))) {
    return at(now, daysUntil(now, WEEKDAYS_ZH[m[2]], Boolean(m[1])), hourOf(t, 9));
  }
  if ((m = /\b(next\s+)?(?:on\s+)?(monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b/i.exec(t))) {
    return at(now, daysUntil(now, WEEKDAYS_EN[m[2].toLowerCase()], Boolean(m[1])), hourOf(t, 9));
  }
  if (/(?:下周|下个星期|next week)/i.test(t)) return at(now, daysUntil(now, 1, false), 9);
  if (/(?:今晚|今天晚上|tonight|this evening)/i.test(t)) {
    const due = at(now, 0, 20);
    return due > now.getTime() ? due : null;
  }
  if (/(?:今天下午|this afternoon)/i.test(t)) {
    const due = at(now, 0, 15);
    return due > now.getTime() ? due : null;
  }
  if (/(?:下班前|今天之内|今天内|end of (?:the )?day|\bEOD\b|later today)/i.test(t)) {
    const due = at(now, 0, 18);
    return due > now.getTime() ? due : now.getTime() + 2 * 3_600_000;
  }
  return null;
}

/** Split a reply into sentences (Chinese and English punctuation, line breaks). */
function sentences(text) {
  return String(text ?? "")
    .replace(/```[\s\S]*?```/g, " ")
    .split(/(?<=[。！!；;])|(?<=[.?？])\s+|\r?\n/)
    .map((s) => s.replace(/^[\s>*\-•\d.)]+/, "").replace(/\s+/g, " ").trim())
    .filter((s) => s.length >= 6);
}

/**
 * Promises in the agent's reply.
 * @param {string} reply the agent's last message of the turn
 * @param {{now?: Date}} [opts]
 * @returns {{text: string, dueAt: number}[]}
 */
export function extractPromises(reply, { now = new Date() } = {}) {
  const out = [];
  for (const s of sentences(reply)) {
    if (!(COMMIT_ZH.test(s) || COMMIT_EN.test(s))) continue;
    if (NOT_A_PROMISE.test(s)) continue;
    const dueAt = dueTimeOf(s, now);
    if (dueAt == null || dueAt <= now.getTime()) continue;
    const text = s.length > MAX_TEXT ? `${s.slice(0, MAX_TEXT - 1)}…` : s;
    if (out.some((p) => p.text === text)) continue;
    out.push({ text, dueAt });
    if (out.length >= MAX_PER_TURN) break;
  }
  return out;
}
