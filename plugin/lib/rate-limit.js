/**
 * 登录限流（v2.6.0）：按来源 IP 固定窗口计数，防弱口令爆破。从 lib/index.js 原样拆出（行为不变）。
 */

/**
 * @param {{ maxFailures?: number, windowMs?: number, blockMs?: number }} [overrides] 即 `config.rateLimit`
 * @returns {{ cfg: object, blocked: (ip: string) => boolean, fail: (ip: string) => void, reset: (ip: string) => boolean }}
 */
export function createLoginRateLimiter(overrides) {
	// 正常用户一次成功即重置计数；frp 等中继场景所有外部请求同源（中继 IP），
	// 阈值 10 次/60s 对单用户足够宽裕（见 docs/CONSOLIDATED-DOCUMENTATION.en.md Part 04 §2）。
	const rateLimitCfg = { maxFailures: 10, windowMs: 60_000, blockMs: 60_000, ...(overrides ?? {}) };
	const rateBuckets = new Map(); // ip -> { count, windowStart, blockedUntil? }
	// 封锁用显式的 blockedUntil 计时：到阈值那一刻起算 blockMs，与 windowMs 无关。
	// 旧实现用 `now - windowStart < blockMs` 判定——blockMs < windowMs 时封锁提前结束，
	// 而失败计数仍 ≥ 阈值，窗口剩余时间内每次猜口令都被放行（blockMs 形同虚设）；
	// blockMs > windowMs 时又被 windowStart 截短。封锁到期即整桶清零，下一个周期重新给 maxFailures 次额度。
	const rateBlocked = (ip) => {
		const b = rateBuckets.get(ip);
		if (b === undefined || b.blockedUntil === undefined) return false;
		if (Date.now() < b.blockedUntil) return true;
		rateBuckets.delete(ip);
		return false;
	};
	const rateFail = (ip) => {
		const now = Date.now();
		let b = rateBuckets.get(ip);
		if (!b || now - b.windowStart >= rateLimitCfg.windowMs) {
			b = { count: 0, windowStart: now };
			rateBuckets.set(ip, b);
		}
		b.count++;
		if (b.count >= rateLimitCfg.maxFailures) b.blockedUntil = now + rateLimitCfg.blockMs;
		// 防内存膨胀（T-83）：超过 512 个来源时先清窗口已过期且未被封锁的桶；仍超限才清最旧的，
		// 且尽量不动正在封锁中的桶（否则 513 个来源的攻击者能把别人的封锁挤掉）。
		if (rateBuckets.size > 512) {
			for (const [k, v] of rateBuckets) {
				const blocked = v.blockedUntil !== undefined && now < v.blockedUntil;
				if (!blocked && now - v.windowStart >= rateLimitCfg.windowMs) rateBuckets.delete(k);
			}
		}
		if (rateBuckets.size > 512) {
			const oldest = [...rateBuckets.entries()]
				.sort((x, y) => (x[1].blockedUntil !== undefined && now < x[1].blockedUntil) - (y[1].blockedUntil !== undefined && now < y[1].blockedUntil) || x[1].windowStart - y[1].windowStart)
				.slice(0, rateBuckets.size - 256)
				.map(([k]) => k);
			for (const k of oldest) rateBuckets.delete(k);
		}
	};
	const rateReset = (ip) => rateBuckets.delete(ip);

	return { cfg: rateLimitCfg, blocked: rateBlocked, fail: rateFail, reset: rateReset };
}
