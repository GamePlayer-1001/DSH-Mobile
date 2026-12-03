/**
 * T-122: pass or fail of a check (test, build, lint) from its output, for when the tool reported no exit status.
 *
 * Only the end of the output is read (where runners print their summary), and only summaries whose meaning is
 * plain: "# fail 0", "All tests passed!", "5 passed in 0.2s", "BUILD SUCCESSFUL" for a pass; "1 failed", "FAILED",
 * "error:" at the start of a line, "error TS2322" for a failure. Both kinds, or neither: null (unknown). A wrong
 * "passed" is worse than "unknown", so anything else stays unknown.
 */
const TAIL_LINES = 80;

const FAIL = [
	/^\s*#\s*fail\s+[1-9]\d*\s*$/m, // node --test (TAP)
	/^\u2139 fail [1-9]\d*\s*$/m, // node --test (spec)
	/\b[1-9]\d* (?:failed|failing)\b/, // jest, vitest, pytest, mocha, dart
	/\b[1-9]\d* (?:errors?|issues?) found\b/, // flutter / dart analyze
	/^Found [1-9]\d* errors?\b/m, // tsc
	/\berror TS\d+:/, // tsc
	/^(?:FAIL|FAILED)\b/m, // jest, go, pytest, unittest
	/^--- FAIL:/m, // go
	/\bSome tests failed\b/, // flutter
	/\bBUILD FAILED\b|\*\* (?:BUILD|TEST) FAILED \*\*/, // gradle, xcodebuild
	/\btest result: FAILED\b/, // cargo
	/^error(?:\[E\d+\])?:/m, // cargo, rustc, swift
	/^\S+:\d+:\d+: (?:fatal )?error:/m, // clang, swift, gcc
	/^npm (?:ERR!|error\b)/m,
];

const PASS = [
	/^\s*#\s*fail\s+0\s*$/m,
	/^\u2139 fail 0\s*$/m,
	/\bAll tests passed!/, // flutter, dart
	/^Tests:\s+\d+ passed, \d+ total/m, // jest
	/^\s*Tests\s+\d+ passed \(\d+\)/m, // vitest
	/^(?:=+ )?\d+ passed(?:, \d+ (?:skipped|deselected|warnings?|xfailed|xpassed))* in [\d.]+s\b/m, // pytest
	/\b\d+ passed, 0 failed\b/,
	/^\s*\d+ passing\b/m, // mocha
	/^ok\s+\S+\s+[\d.]+s\b/m, // go
	/\btest result: ok\./, // cargo
	/^OK(?: \([^)]*\))?\s*$/m, // python unittest
	/\bBUILD SUCCESSFUL\b|\*\* (?:BUILD|TEST) SUCCEEDED \*\*/, // gradle, xcodebuild
	/^No issues found!/m, // flutter / dart analyze
];

/** @returns {boolean|null} true: passed, false: failed, null: the output does not say plainly. */
export function inferCheckOutcome(text) {
	if (typeof text !== "string" || text.trim() === "") return null;
	const tail = text.trimEnd().split("\n").slice(-TAIL_LINES).join("\n");
	const failed = FAIL.some((re) => re.test(tail));
	const passed = PASS.some((re) => re.test(tail));
	return failed === passed ? null : passed;
}
