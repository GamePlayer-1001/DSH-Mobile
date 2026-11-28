/**
 * 中继用到的密码学原语，优先用 Node 内置的 crypto。
 * 这里不实现任何原语，只是把 Node 的 KeyObject 接口包成「裸 32 字节」的形态，供 Noise 与配对使用。
 *
 * 例外：ChaCha20-Poly1305。DeepSeek Harness 桌面版跑在 Electron 里，Electron 的 Node 用 BoringSSL 编译，
 * `createCipheriv("chacha20-poly1305")` 抛 ERR_CRYPTO_UNKNOWN_CIPHER（2026-11-25 在 Windows 桌面版 0.2.1-rc.5 上实测：
 * 加密配对、中继全部失败）。那时改用 @noble/ciphers 的纯 JS 实现（审计过、零依赖），结果与 RFC 8439 一致，两边互通。
 *
 * 原语：X25519（DH）、Ed25519（中继侧证明房间所有权）、ChaCha20-Poly1305（AEAD）、SHA-256 / HMAC-SHA256。
 */
import {
	createCipheriv, createDecipheriv, createHash, createHmac, createPrivateKey, createPublicKey,
	diffieHellman, generateKeyPairSync, randomBytes, sign as edSign, verify as edVerify, timingSafeEqual,
} from "node:crypto";
import { chacha20poly1305 } from "@noble/ciphers/chacha.js";

export const EMPTY = new Uint8Array(0);

const X25519_SPKI = Buffer.from("302a300506032b656e032100", "hex");
const X25519_PKCS8 = Buffer.from("302e020100300506032b656e04220420", "hex");
const ED25519_SPKI = Buffer.from("302a300506032b6570032100", "hex");
const ED25519_PKCS8 = Buffer.from("302e020100300506032b657004220420", "hex");

const u8 = (b) => new Uint8Array(b.buffer, b.byteOffset, b.byteLength);

export const b64u = {
	enc: (bytes) => Buffer.from(bytes).toString("base64url"),
	dec: (s) => {
		if (typeof s !== "string" || !/^[A-Za-z0-9_-]*$/.test(s)) throw new Error("bad base64url");
		return new Uint8Array(Buffer.from(s, "base64url"));
	},
};
export const hex = (bytes) => Buffer.from(bytes).toString("hex");
export const concat = (...parts) => u8(Buffer.concat(parts.map((p) => Buffer.from(p))));
export const randomBytesU8 = (n) => u8(randomBytes(n));

/** 常量时间比较（长度不同直接 false）。 */
export const equalBytes = (a, b) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

// ── X25519 ──────────────────────────────────────────────────────────────────
const x25519Priv = (raw) => {
	if (raw.length !== 32) throw new Error("x25519 private key must be 32 bytes");
	return createPrivateKey({ key: Buffer.concat([X25519_PKCS8, Buffer.from(raw)]), format: "der", type: "pkcs8" });
};
const x25519Pub = (raw) => {
	if (raw.length !== 32) throw new Error("x25519 public key must be 32 bytes");
	return createPublicKey({ key: Buffer.concat([X25519_SPKI, Buffer.from(raw)]), format: "der", type: "spki" });
};
/** 由私钥算公钥。 */
export const x25519PublicOf = (priv) => b64uToU8(createPublicKey(x25519Priv(priv)).export({ format: "jwk" }).x);
const b64uToU8 = (s) => new Uint8Array(Buffer.from(s, "base64url"));

export function x25519Generate() {
	const { privateKey } = generateKeyPairSync("x25519");
	const jwk = privateKey.export({ format: "jwk" });
	return { priv: b64uToU8(jwk.d), pub: b64uToU8(jwk.x) };
}
/** 32 字节共享密钥；对端是低阶点时 OpenSSL 会抛错，调用方当握手失败处理。 */
export function x25519Dh(priv, pub) {
	return u8(diffieHellman({ privateKey: x25519Priv(priv), publicKey: x25519Pub(pub) }));
}

// ── Ed25519（只用于中继侧证明「这个房间是我的」）──────────────────────────────────
export function ed25519Generate() {
	const { privateKey } = generateKeyPairSync("ed25519");
	const jwk = privateKey.export({ format: "jwk" });
	return { priv: b64uToU8(jwk.d), pub: b64uToU8(jwk.x) };
}
export function ed25519Sign(priv, message) {
	return u8(edSign(null, Buffer.from(message), createPrivateKey({ key: Buffer.concat([ED25519_PKCS8, Buffer.from(priv)]), format: "der", type: "pkcs8" })));
}
export function ed25519Verify(pub, message, signature) {
	try {
		if (pub.length !== 32 || signature.length !== 64) return false;
		const key = createPublicKey({ key: Buffer.concat([ED25519_SPKI, Buffer.from(pub)]), format: "der", type: "spki" });
		return edVerify(null, Buffer.from(message), key, Buffer.from(signature));
	} catch {
		return false;
	}
}

// ── 哈希 / HMAC / HKDF（Noise 规范 §4.3 的 HKDF，基于 HMAC）──────────────────────
export const sha256 = (...parts) => {
	const h = createHash("sha256");
	for (const p of parts) h.update(p);
	return u8(h.digest());
};
const hmac = (key, ...parts) => {
	const h = createHmac("sha256", key);
	for (const p of parts) h.update(p);
	return u8(h.digest());
};
/** Noise HKDF：返回 n（2 或 3）个 32 字节输出。 */
export function hkdf(chainingKey, inputKeyMaterial, n) {
	const tempKey = hmac(chainingKey, inputKeyMaterial);
	const out1 = hmac(tempKey, Uint8Array.of(1));
	const out2 = hmac(tempKey, out1, Uint8Array.of(2));
	if (n === 2) return [out1, out2];
	return [out1, out2, hmac(tempKey, out2, Uint8Array.of(3))];
}

// ── ChaCha20-Poly1305（Noise 的 nonce：4 字节 0 + 8 字节小端计数）──────────────────
const nonceFor = (counter) => {
	const n = Buffer.alloc(12);
	n.writeBigUInt64LE(BigInt(counter), 4);
	return n;
};
/** Does this Node have chacha20-poly1305 (not Electron's BoringSSL build)? Decided once. Tests can force it. */
let nativeAead;
export function nativeAeadAvailable() {
	if (nativeAead === undefined) {
		try {
			createCipheriv("chacha20-poly1305", Buffer.alloc(32), Buffer.alloc(12), { authTagLength: 16 });
			nativeAead = true;
		} catch {
			nativeAead = false;
		}
	}
	return nativeAead;
}
/** Test hook: `false` forces the pure-JS path, `undefined` probes again. */
export function _forceNativeAead(value) {
	nativeAead = value;
}
export function aeadEncrypt(key, counter, ad, plaintext) {
	if (!nativeAeadAvailable()) return u8(Buffer.from(chacha20poly1305(Uint8Array.from(key), u8(nonceFor(counter)), Uint8Array.from(ad)).encrypt(Uint8Array.from(plaintext))));
	const c = createCipheriv("chacha20-poly1305", Buffer.from(key), nonceFor(counter), { authTagLength: 16 });
	c.setAAD(Buffer.from(ad), { plaintextLength: plaintext.length });
	return concat(c.update(Buffer.from(plaintext)), c.final(), c.getAuthTag());
}
/** 认证失败抛错（不泄漏原因）。 */
export function aeadDecrypt(key, counter, ad, ciphertext) {
	if (ciphertext.length < 16) throw new Error("ciphertext too short");
	if (!nativeAeadAvailable()) return u8(Buffer.from(chacha20poly1305(Uint8Array.from(key), u8(nonceFor(counter)), Uint8Array.from(ad)).decrypt(Uint8Array.from(ciphertext))));
	const body = ciphertext.subarray(0, ciphertext.length - 16);
	const tag = ciphertext.subarray(ciphertext.length - 16);
	const d = createDecipheriv("chacha20-poly1305", Buffer.from(key), nonceFor(counter), { authTagLength: 16 });
	d.setAAD(Buffer.from(ad), { plaintextLength: body.length });
	d.setAuthTag(Buffer.from(tag));
	return concat(d.update(Buffer.from(body)), d.final());
}
