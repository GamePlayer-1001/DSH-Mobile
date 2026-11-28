/** handleApi's route groups (lib/routes/*.js) return this when the request is not one of theirs (T-53). */
export const NOT_HANDLED = Symbol("not-handled");

/**
 * Run handleApi's route groups in order, with the timing they had as blocks of one function: a group that does
 * not own the request reaches its end without awaiting and sets `miss.now`, so the next group runs at once and the
 * owning route starts (and attaches its body listeners) in the same tick handleApi was called. Awaiting every
 * group instead would spend microtasks first, and a body that arrives in between would be missed.
 * @returns {Promise<boolean>} true when a group handled the request
 */
export async function runRouteGroups(groups, deps, req, res, url, rest, method) {
	for (const group of groups) {
		const miss = { now: false };
		const result = group(deps, req, res, url, rest, method, miss);
		if (miss.now) continue;
		// It awaited: either it handled the request, or it fell through afterwards (NOT_HANDLED).
		if ((await result) !== NOT_HANDLED) return true;
	}
	return false;
}
