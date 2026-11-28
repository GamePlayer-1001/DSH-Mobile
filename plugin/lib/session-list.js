/**
 * 会话列表排序键与「消息时间表」剪枝计划（纯函数）。
 * 从 lib/index.js 原样拆出（行为不变）。
 */
import { isVisibleConversationMessage } from "./timeline.js";

/**
 * 会话列表排序键（ADR 0013）：`lastMessageAt` → `lastActivity` → `createdAt`。
 * 后两级只为旧内核/旧插件降级保留，新版正常路径恒有 `lastMessageAt`。
 */
export const sessionListSortKey = (row) => {
	if (typeof row?.lastMessageAt === "number") return row.lastMessageAt;
	if (typeof row?.lastActivity === "number") return row.lastActivity;
	return typeof row?.createdAt === "number" ? row.createdAt : 0;
};

/** 会话列表排序：时间倒序；**等值时以 id 为次级键**，保证顺序稳定不抖动（US29）。 */
export const compareSessionsForList = (a, b) => {
	const diff = sessionListSortKey(b) - sessionListSortKey(a);
	if (diff !== 0) return diff;
	return String(a?.id ?? "").localeCompare(String(b?.id ?? ""));
};

/** 取会话日志里最新一条**可见对话消息**的时间（回填用）；无消息返回 null。 */
export const latestMessageTimeOf = (events) => {
	let latest = null;
	for (const event of events ?? []) {
		if (!isVisibleConversationMessage(event)) continue;
		const time = typeof event.time === "number" && Number.isFinite(event.time) ? event.time : null;
		if (time === null) continue;
		if (latest === null || time > latest) latest = time;
	}
	return latest;
};

/** 完整语料观测的新鲜度上限：超过它说明最近没人拉过列表，语料可能落后于新建会话。 */
export const CORPUS_FRESH_MS = 30 * 60 * 1000;

/**
 * 规划 `messageTimeMap` 的存在性剪枝（**纯函数**，供契约自检直接断言）。
 *
 * 为什么按存在性、而不按消息时间的新旧：该表的值是「最近一条消息**发生**的时间」，
 * 不是记录的时效。一个 10 天没说话但**依然存在**的会话若被删掉排序键，就会掉回
 * `lastActivity` 排序而莫名上浮，并触发反复回填。所以只在**会话确实消失**时清理。
 *
 * 三条安全约束：
 *  1. 从未观测过完整语料（`corpusObservedAt === 0`）→ 不剪枝（回退分支只有活动会话，
 *     拿它当"全量"会误删休眠会话）；
 *  2. 观测过旧（超过 [CORPUS_FRESH_MS]）→ 不剪枝，且清空待确认集合（否则陈旧判断会被
 *     当成"第一次确认"，下一轮直接误删）；
 *  3. 连续两次观测都缺失才删（[misses] 是上一次的待删集合），躲开"新建会话尚未落盘"竞态。
 *
 * @returns `{ remove, misses }`：本轮应删除的 id，以及下一轮的待确认集合。
 */
export const planMessageTimePrune = ({
	messageTimeIds,
	corpusIds,
	corpusObservedAt,
	misses = new Set(),
	now,
	freshMs = CORPUS_FRESH_MS,
}) => {
	const corpus = corpusIds instanceof Set ? corpusIds : new Set(corpusIds ?? []);
	const fresh = corpusObservedAt > 0 && corpus.size > 0 && now - corpusObservedAt <= freshMs;
	if (!fresh) {
		// 无观测/观测过旧：不剪枝；丢弃待确认集合，避免陈旧判断变成"已确认"
		return { remove: [], misses: new Set() };
	}
	const nextMisses = new Set();
	const remove = [];
	for (const id of messageTimeIds ?? []) {
		if (corpus.has(id)) continue; // 会话仍存在：保留排序键（哪怕是很久以前的）
		if (misses.has(id)) remove.push(id); // 连续两次缺失 → 确认消失
		else nextMisses.add(id); // 第一次缺失 → 待下轮确认
	}
	return { remove, misses: nextMisses };
};
