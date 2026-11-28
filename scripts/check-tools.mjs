// Checks every tool under tools/ with the plugin's own rules (plugin/lib/toolbox.js), plus the rules
// of this repository: the folder is named after the tool id, ids are unique, and tool.json names an
// author and a license. Writes tools/index.json with --write; without it, fails when the file is stale.
//
//   node scripts/check-tools.mjs           check (CI)
//   node scripts/check-tools.mjs --write   check and rewrite tools/index.json
import { readFileSync, readdirSync, writeFileSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { packageToolFolder } from "../plugin/lib/toolbox.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const toolsDir = join(root, "tools");
const indexPath = join(toolsDir, "index.json");
const write = process.argv.includes("--write");

const errors = [];
const tools = [];
const seen = new Set();
for (const ent of readdirSync(toolsDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
	if (!ent.isDirectory()) continue;
	const dir = join(toolsDir, ent.name);
	const pkg = packageToolFolder(dir);
	if (!pkg.ok) { errors.push(`${ent.name}: ${pkg.error}`); continue; }
	const raw = JSON.parse(readFileSync(join(dir, "tool.json"), "utf8"));
	if (raw.id !== ent.name) errors.push(`${ent.name}: the folder must be named after the tool id ("${raw.id}")`);
	if (seen.has(raw.id)) errors.push(`${ent.name}: duplicate id "${raw.id}"`);
	seen.add(raw.id);
	for (const k of ["author", "license"]) {
		if (typeof raw[k] !== "string" || raw[k].trim() === "" || raw[k].length > 80) errors.push(`${ent.name}: tool.json needs "${k}" (a short string)`);
	}
	tools.push({ id: raw.id, name: raw.name, version: raw.version ?? "1.0.0", description: raw.description ?? "", author: raw.author, license: raw.license, path: `tools/${ent.name}` });
}

const index = JSON.stringify({ schema: "dsh-mobile.tool-index/1", tools }, null, 2) + "\n";
if (write) writeFileSync(indexPath, index);
else if (!existsSync(indexPath) || readFileSync(indexPath, "utf8") !== index) errors.push("tools/index.json is out of date: run node scripts/check-tools.mjs --write");

if (errors.length) { console.error(errors.map((e) => `✖ ${e}`).join("\n")); process.exit(1); }
console.log(`✔ ${tools.length} tool(s) OK`);
