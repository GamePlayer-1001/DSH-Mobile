/**
 * 配对指纹的算法与显示格式——**电脑端与手机端共用这一份定义**。
 *
 * 为什么单独抽一个文件：手机（Dart）和电脑（JS）各自算一次指纹，只要算法或分组
 * 差一点，用户就会看到两个不同的字符串，然后合理地拒绝连接——一个安全功能
 * 变成「连不上」的元凶。把电脑侧的算法收在这里，测试可以直接对着它跑，
 * 而不是去 `lib/client.js` 那个需要完整 React/浏览器沙箱才能加载的模块里取。
 *
 * 手机侧的对应实现：`dsh-mobile-app/lib/relay/fingerprint.dart`。
 * 两边的测试（`test/pairing-fingerprint.test.mjs` 与
 * `dsh-mobile-app/test/relay_fingerprint_test.dart`）都用同一组向量对拍，
 * 改任何一边都必须同时改另一边。
 *
 * 算法与服务端设备列表 `lib/relay/devices.js` 的 `fingerprint()` 一致：
 * sha256(公钥) 的十六进制前 16 个字符。
 */
import { createHash } from "node:crypto";

/** 指纹的十六进制长度。 */
export const FINGERPRINT_HEX_LEN = 16;

/**
 * 算一把 X25519 公钥的指纹。
 *
 * @param {Buffer|Uint8Array} publicKey 32 字节公钥
 * @returns {string} 16 位小写十六进制
 */
export function pairingFingerprint(publicKey) {
  if (!publicKey || publicKey.length !== 32) {
    throw new Error(`公钥必须是 32 字节（X25519），实际 ${publicKey?.length ?? 0}`);
  }
  return createHash("sha256").update(publicKey).digest("hex").slice(0, FINGERPRINT_HEX_LEN);
}

/**
 * 把 16 位十六进制拆成 4 组 4 位，供界面显示。
 *
 * 分组是为了能一眼念出来、也方便和另一块屏幕逐段比。一整串 16 位连着写，
 * 眼睛会串行——而这一串的意义正是让人认真核对。
 *
 * 非法输入原样返回（不抛）：这是展示层，不该因为一个坏字符串把面板弄崩。
 *
 * @param {string} hex
 * @returns {string}
 */
export function formatPairingFingerprint(hex) {
  const clean = String(hex ?? "").toLowerCase().replace(/[^0-9a-f]/g, "");
  if (clean.length !== FINGERPRINT_HEX_LEN) return String(hex ?? "");
  return [
    clean.slice(0, 4),
    clean.slice(4, 8),
    clean.slice(8, 12),
    clean.slice(12, 16),
  ].join(" ");
}
