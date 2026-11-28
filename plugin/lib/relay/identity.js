/**
 * 电脑的长期身份：两把密钥，各司其职。
 *   * X25519 静态密钥  —— Noise 握手里证明「我是这台电脑」，公钥放进配对二维码，手机据此认人。
 *   * Ed25519 密钥     —— 只对中继证明「这个房间是我的」。房间号 = SHA-256(Ed25519 公钥) 的前 16 字节。
 * 存在 `<状态目录>/relay/identity.json`（0600，原子写）。私钥只在本机，永不上传、永不进日志。
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { b64u, ed25519Generate, equalBytes, hex, sha256, x25519Generate, x25519PublicOf } from "./crypto.js";

export const roomIdOf = (edPublicKey) => hex(sha256(edPublicKey).subarray(0, 16));

const valid = (raw) => {
	try {
		if (raw?.v !== 1) return null;
		const ed = { pub: b64u.dec(raw.ed25519.pub), priv: b64u.dec(raw.ed25519.priv) };
		const x = { pub: b64u.dec(raw.x25519.pub), priv: b64u.dec(raw.x25519.priv) };
		if (ed.pub.length !== 32 || ed.priv.length !== 32 || x.pub.length !== 32 || x.priv.length !== 32) return null;
		if (!equalBytes(x25519PublicOf(x.priv), x.pub)) return null; // 公私钥必须配对，否则这份文件已损坏
		return { ed, x };
	} catch {
		return null;
	}
};

/**
 * 读取身份；没有就生成并落盘。文件存在但损坏时**不覆盖**：改名留档后再生成（旧文件已不可用，
 * 但留着方便排查，也不会因为一次读失败就悄悄销毁一个有效身份）。
 */
/**
 * Replace the PC's identity with a fresh one (T-62: after a device is revoked). The old private
 * keys are overwritten, not kept: a revoked phone must not be able to talk to this PC again.
 * Every phone pinned the old public key and room, so all of them have to pair again.
 */
export function rotateIdentity(dir) {
	const file = join(dir, "identity.json");
	const ed = ed25519Generate();
	const x = x25519Generate();
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	const tmp = `${file}.${process.pid}.tmp`;
	writeFileSync(
		tmp,
		`${JSON.stringify({ v: 1, ed25519: { pub: b64u.enc(ed.pub), priv: b64u.enc(ed.priv) }, x25519: { pub: b64u.enc(x.pub), priv: b64u.enc(x.priv) } })}\n`,
		{ mode: 0o600 },
	);
	renameSync(tmp, file);
	try {
		chmodSync(file, 0o600);
	} catch {
		/* Windows 上无意义 */
	}
	return { ed, x, roomId: roomIdOf(ed.pub), file, created: true };
}

/** How long an old room keeps answering after a rotation (T-62 fix). */
export const RETIRED_ROOM_MS = 7 * 24 * 60 * 60_000;
const MAX_RETIRED = 4;
const encodeIdentity = (id) => ({ v: 1, ed25519: { pub: b64u.enc(id.ed.pub), priv: b64u.enc(id.ed.priv) }, x25519: { pub: b64u.enc(id.x.pub), priv: b64u.enc(id.x.priv) } });

/**
 * Identities replaced by a rotation, still used for a while to answer their old room
 * (`<dir>/retired.json`, 0600): phones that dial it get 4401 "revoked, pair again" instead of
 * waiting for a computer that never comes. Expired entries are dropped on every read.
 * @returns {{ identity: object, until: number }[]}
 */
export function loadRetiredIdentities(dir, now = Date.now()) {
	const file = join(dir, "retired.json");
	if (!existsSync(file)) return [];
	let raw;
	try {
		raw = JSON.parse(readFileSync(file, "utf8"));
	} catch {
		return [];
	}
	const live = (Array.isArray(raw?.items) ? raw.items : [])
		.filter((item) => Number.isFinite(item?.until) && item.until > now)
		.map((item) => ({ until: item.until, parsed: valid(item.identity) }))
		.filter((item) => item.parsed)
		.map(({ until, parsed }) => ({ until, identity: { ...parsed, roomId: roomIdOf(parsed.ed.pub) } }));
	if (live.length !== (raw?.items?.length ?? 0)) saveRetired(dir, live);
	return live;
}

function saveRetired(dir, items) {
	const file = join(dir, "retired.json");
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	const tmp = `${file}.${process.pid}.tmp`;
	writeFileSync(tmp, `${JSON.stringify({ items: items.map((i) => ({ until: i.until, identity: encodeIdentity(i.identity) })) })}\n`, { mode: 0o600 });
	renameSync(tmp, file);
}

/** Keep `identity` answering its old room until `until`. Returns the live list. */
export function retireIdentity(dir, identity, until) {
	const items = [...loadRetiredIdentities(dir), { identity, until }].slice(-MAX_RETIRED);
	saveRetired(dir, items);
	return items;
}

export function loadOrCreateIdentity(dir, { log = () => {} } = {}) {
	const file = join(dir, "identity.json");
	if (existsSync(file)) {
		let parsed = null;
		try {
			parsed = valid(JSON.parse(readFileSync(file, "utf8")));
		} catch {
			parsed = null;
		}
		if (parsed) return { ...parsed, roomId: roomIdOf(parsed.ed.pub), file, created: false };
		const backup = `${file}.corrupt-${Date.now()}`;
		renameSync(file, backup);
		log(`relay: 身份文件损坏，已改名为 ${backup} 并重新生成——已配对的手机需要重新配对`);
	}
	const ed = ed25519Generate();
	const x = x25519Generate();
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	const tmp = `${file}.${process.pid}.tmp`;
	writeFileSync(
		tmp,
		`${JSON.stringify({ v: 1, ed25519: { pub: b64u.enc(ed.pub), priv: b64u.enc(ed.priv) }, x25519: { pub: b64u.enc(x.pub), priv: b64u.enc(x.priv) } })}\n`,
		{ mode: 0o600 },
	);
	renameSync(tmp, file);
	try {
		chmodSync(file, 0o600);
	} catch {
		/* Windows 上无意义 */
	}
	return { ed, x, roomId: roomIdOf(ed.pub), file, created: true };
}
