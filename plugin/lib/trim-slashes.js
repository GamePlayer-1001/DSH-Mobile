/** Drops trailing "/" characters. A loop, not `/\/+$/`: that regex is quadratic on long runs of "/" (CodeQL js/polynomial-redos). */
export function trimTrailingSlashes(s) {
	let end = s.length;
	while (end > 0 && s.charCodeAt(end - 1) === 47) end--;
	return end === s.length ? s : s.slice(0, end);
}
