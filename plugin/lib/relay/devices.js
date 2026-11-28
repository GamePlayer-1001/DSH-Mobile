/**
 * 已配对设备 + 一次性配对码。
 *
 * 取代「一个共享口令授权所有手机」：每台手机一把自己的 X25519 静态密钥，电脑只放行名单里的密钥，
 * 丢了手机在桌面上「撤销」即可，其它手机不受影响。口令不再经过网络。
 *
 * 配对：桌面生成一次性配对码（5 分钟内有效、只能用一次、最多同时 5 个），放进二维码。手机第一次握手时
 * 在加密负载里带上它；电脑核对通过就把这台手机的公钥登记进名单。以后重连只认公钥。
 *
 * T-71: every code and every device remembers what it was made for. `relay: false` = the desktop's
 * default QR, an encrypted pairing on the local network only (no relay URL in the link); `relay:
 * true` = the remote-access QR. The on-demand relay logic (./on-demand.js) only counts the second
 * kind, so pairing a phone for the LAN never keeps this PC on our relay (C-04). Devices saved before
 * T-71 were all paired through the remote-access QR and load as `relay: true`.
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { b64u, equalBytes, hex, randomBytesU8, sha256 } from "./crypto.js";

export const OTP_TTL_MS = 5 * 60_000;
export const MAX_PENDING_OTPS = 5;
export const MAX_DEVICES = 16;
const NAME_MAX = 40;

const cleanName = (s) => {
	const name = String(s ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, NAME_MAX);
	return name === "" ? "Phone" : name;
};
const fingerprint = (pub) => hex(sha256(pub)).slice(0, 16);

export class DeviceStore {
	constructor({ dir, now = Date.now, otpTtlMs = OTP_TTL_MS, maxDevices = MAX_DEVICES } = {}) {
		this.file = join(dir, "devices.json");
		this.dir = dir;
		this.now = now;
		this.otpTtlMs = otpTtlMs;
		this.maxDevices = maxDevices;
		this.devices = [];
		this.otps = new Map(); // sha256(otp) hex -> { expiresAt, name }
		this.revokeListeners = new Set();
		this.lastPersist = 0;
		this.#load();
	}

	#load() {
		if (!existsSync(this.file)) return;
		try {
			const raw = JSON.parse(readFileSync(this.file, "utf8"));
			if (raw?.v !== 1 || !Array.isArray(raw.devices)) return;
			this.devices = raw.devices
				.map((d) => ({ id: String(d.id), name: cleanName(d.name), pub: b64u.dec(d.pub), createdAt: Number(d.createdAt) || 0, lastSeen: Number(d.lastSeen) || 0, relay: d.relay !== false }))
				.filter((d) => d.pub.length === 32 && d.id === fingerprint(d.pub));
		} catch {
			/* 损坏的名单 = 没有已配对设备（宁可让人重新配对，也不放行不认识的东西） */
		}
	}
	#persist() {
		mkdirSync(this.dir, { recursive: true, mode: 0o700 });
		const tmp = `${this.file}.${process.pid}.tmp`;
		const body = { v: 1, devices: this.devices.map((d) => ({ id: d.id, name: d.name, pub: b64u.enc(d.pub), createdAt: d.createdAt, lastSeen: d.lastSeen, relay: d.relay !== false })) };
		writeFileSync(tmp, `${JSON.stringify(body)}\n`, { mode: 0o600 });
		renameSync(tmp, this.file);
		try {
			chmodSync(this.file, 0o600);
		} catch {
			/* Windows */
		}
		this.lastPersist = this.now();
	}

	/** 给 UI 看的列表：不含公钥全文，只有稳定的 id（公钥指纹）。 */
	list() {
		return this.devices.map(({ id, name, createdAt, lastSeen, relay }) => ({ id, name, createdAt, lastSeen, via: relay === false ? "lan" : "relay" }));
	}
	/** How many devices were paired for remote access (the relay), not only for the LAN (T-71, C-04). */
	relayPaired() {
		return this.devices.filter((d) => d.relay !== false).length;
	}
	find(pub) {
		return this.devices.find((d) => equalBytes(d.pub, pub)) ?? null;
	}
	touch(device) {
		device.lastSeen = this.now();
		if (this.now() - this.lastPersist > 60_000) this.#persist();
	}

	/** Void every pairing code not yet used (T-62: codes shown with a key that is being replaced). */
	cancelPairings() {
		const n = this.otps.size;
		this.otps.clear();
		return n;
	}

	/** 撤销设备；返回是否真的删掉了。监听者（连接器）据此踢掉它正在用的连接。 */
	revoke(id) {
		const i = this.devices.findIndex((d) => d.id === id);
		if (i < 0) return false;
		const [gone] = this.devices.splice(i, 1);
		this.#persist();
		for (const fn of this.revokeListeners) fn(gone.id);
		return true;
	}
	onRevoke(fn) {
		this.revokeListeners.add(fn);
		return () => this.revokeListeners.delete(fn);
	}

	/**
	 * 生成一次性配对码。返回明文码（只此一次）与过期时间。
	 * `relay: false` = a code for the LAN-only QR (T-71): the phone it pairs is a LAN device.
	 */
	createPairing(name, { relay = true } = {}) {
		this.#sweep();
		while (this.otps.size >= MAX_PENDING_OTPS) this.otps.delete(this.otps.keys().next().value); // 最旧的让位
		const otp = b64u.enc(randomBytesU8(16));
		const expiresAt = this.now() + this.otpTtlMs;
		this.otps.set(hex(sha256(otp)), { expiresAt, name: name ? cleanName(name) : undefined, relay: relay !== false });
		return { otp, expiresAt };
	}
	#sweep() {
		const t = this.now();
		for (const [k, v] of this.otps) if (v.expiresAt <= t) this.otps.delete(k);
	}
	/** Codes still valid. `{ relay: true }` counts only remote-access codes (T-71, C-04). */
	pendingPairings({ relay } = {}) {
		this.#sweep();
		if (relay === undefined) return this.otps.size;
		let n = 0;
		for (const v of this.otps.values()) if ((v.relay !== false) === relay) n++;
		return n;
	}
	/** 最后一个还有效的配对码什么时候过期（毫秒时间戳）；没有则 0。按需连接用它决定何时可以断开中继。 */
	pairingExpiry({ relay } = {}) {
		this.#sweep();
		let latest = 0;
		for (const v of this.otps.values()) {
			if (relay !== undefined && (v.relay !== false) !== relay) continue;
			if (v.expiresAt > latest) latest = v.expiresAt;
		}
		return latest;
	}

	/**
	 * 握手成功之后、放行之前的最后一道关：这把公钥是不是我们认的？
	 * @returns {{ device, newlyPaired:boolean } | { refused:"full" } | null} null = 拒绝（不要回应、直接踢掉）；
	 *   `{ refused: "full" }` = 配对码有效但设备名单满了：码**不作废**（撤销一台旧手机后同一个码还能用），
	 *   连接器据此用单独的关闭原因告诉手机「已配对设备已满」，而不是让它以为码过期了。
	 */
	authorize(pub, info = {}) {
		const known = this.find(pub);
		if (known) {
			// A LAN-only phone that scans the remote-access QR with the same key: it is a relay
			// device from now on (T-71). The code is used up, as for a new pairing.
			if (known.relay === false && typeof info.otp === "string" && info.otp !== "" && info.otp.length <= 64) {
				this.#sweep();
				const key = hex(sha256(info.otp));
				if (this.otps.get(key)?.relay) {
					this.otps.delete(key);
					known.relay = true;
					this.#persist();
				}
			}
			this.touch(known);
			return { device: known, newlyPaired: false };
		}
		const otp = typeof info.otp === "string" ? info.otp : "";
		if (otp === "" || otp.length > 64) return null;
		this.#sweep();
		const key = hex(sha256(otp));
		const entry = this.otps.get(key);
		if (!entry) return null;
		// 名额先查：满了就拒绝但不消耗配对码（以前先作废再拒绝，手机看到的是误导人的「已过期或已被使用」）
		if (this.devices.length >= this.maxDevices) return { refused: "full" };
		this.otps.delete(key); // 一次性：从这里起无论后面成不成功，这个码都作废
		const device = {
			id: fingerprint(pub),
			name: cleanName(info.name ?? entry.name),
			pub: pub.slice(),
			createdAt: this.now(),
			lastSeen: this.now(),
			relay: entry.relay !== false,
		};
		this.devices.push(device);
		this.#persist();
		return { device, newlyPaired: true };
	}
}
