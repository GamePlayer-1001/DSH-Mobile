/**
 * HTTP routes: desktop-only QR config and relay pairing/revoke.
 *
 * Moved verbatim out of handleApi in lib/index.js (T-53). `deps` is the plugin's live state (see
 * routeDeps in lib/index.js). A request that is not one of these sets miss.now and returns NOT_HANDLED, so
 * handleApi goes on (see runRouteGroups in ./route-groups.js).
 */
import { join } from "node:path";
import QRCode from "qrcode";
import { mobileRemoteStateDir, rotateAuthToken } from "../auto-config.js";
import { requireGet, requirePost, sendJson } from "../http-util.js";
import { b64u as relayB64u } from "../relay/crypto.js";
import { pairingFingerprint as pairingFingerprintOf } from "../relay/fingerprint.js";
import { RETIRED_ROOM_MS, retireIdentity, rotateIdentity } from "../relay/identity.js";
import { buildPairingUri } from "../relay/pairing.js";
import { NOT_HANDLED } from "./route-groups.js";

export async function handlePairingRoutes(deps, req, res, url, rest, method, miss) {
	const {
		authEnabled, basePath, config, connections, ctx, dropConn, error, ipv4Addresses, lanNoiseUrls, lanPort,
		localDesktopGate, openRetiredRoom, privateFirst, readJson, tokenInfo,
	} = deps;
	if (rest === "/qr-config") {
		// 桌面 GUI（dsh 设置页客户端模块）拉取"连接移动端设备"二维码数据。
		// 二维码内容含访问口令，必须确保它只在桌面屏幕上展示。
		// 只看 TCP 对端是不是回环不够——本机的反代/隧道客户端同样从 127.0.0.1 回连，
		// 见 localDesktopGate 的说明与 test/qr-config-gate.test.mjs 的复现。
		if (requireGet(method, res)) return;
		const gate = localDesktopGate(req);
		if (!gate.ok) return error(res, 403, gate.code, gate.detail);
		// v2.9.0：LAN 桥实际监听成功 → 二维码首要地址 = 桥地址（手机扫码直连；本机回环地址对
		// 手机不可达，不再展示）；绑定失败 → 回退 webserver 地址（不会指向死端口）
		const qrUrls = deps.lanBridgeListening
			? [...privateFirst(ipv4Addresses())].map((ip) => `http://${ip}:${lanPort}${basePath}`)
			: [...privateFirst(ipv4Addresses()), "127.0.0.1"].map((ip) => `http://${ip}:${ctx.webServer.port}${basePath}`);
		sendJson(res, 200, {
			ok: true,
			urls: qrUrls,
			token: config.authToken,
			path: basePath,
		});
		return;
	}

	// ── 端到端加密中继的桌面管理端点（v3.3）：只给电脑本机桌面 GUI（localDesktopGate），不走口令 ──
	if (rest === "/relay/status") {
		if (requireGet(method, res)) return;
		const gate = localDesktopGate(req);
		if (!gate.ok) return error(res, 403, gate.code, gate.detail);
		sendJson(res, 200, {
			ok: true,
			// Remote access (the relay) is allowed. The encrypted LAN path is `lanNoise` (T-71):
			// it can be on with the relay off.
			enabled: deps.relay?.remote === true,
			lanNoise: lanNoiseUrls().length > 0,
			...(deps.relay
				? {
					// 待命 = 允许使用中继，但现在没有连着：没有已配对的手机，也没有有效的配对码
					standby: !deps.relay.demand.active,
					roomId: deps.relay.identity.roomId,
					publicKey: relayB64u.enc(deps.relay.identity.x.pub),
					relays: deps.relay.connector.status(),
					devices: deps.relay.devices.list(),
					pendingPairings: deps.relay.devices.pendingPairings(),
				}
				: {}),
		});
		return;
	}
	if (rest === "/relay/pairing") {
		if (requirePost(method, res)) return;
		const gate = localDesktopGate(req);
		if (!gate.ok) return error(res, 403, gate.code, gate.detail);
		const body = await readJson(req, res, 4096);
		if (body === undefined) return;
		// T-71 (D-01, C-15): `mode: "lan"` is the desktop's default QR, an encrypted pairing on the
		// local network (free, no account). With the relay allowed it also names the relay and the
		// phone counts as a relay device: away from home it needs the PC on the relay to set up a
		// direct (P2P) connection (owner, 2026-11-26). With `relay.enabled: false` it stays LAN only.
		// Anything else is the remote-access QR (relay + LAN), which needs the relay.
		const lanOnly = body?.mode === "lan";
		if (lanOnly) {
			if (!deps.relay || lanNoiseUrls().length === 0) return error(res, 409, "lan-noise-unavailable", "局域网加密通道不可用（LAN 桥没有在监听）/ the encrypted LAN path is not available (the LAN bridge is not listening)");
		} else if (!deps.relay?.remote) {
			return error(res, 409, "relay-disabled", "未启用中继：在 cordis.patch.yml 的 mobile-remote 配置里设置 relay.enabled 与 relay.urls");
		}
		// T-62 fix: a code made now would carry the key that is about to be replaced.
		if (deps.relay.rotating) return error(res, 409, "relay-rotating", "正在更换中继密钥，请稍后再试 / the relay key is being replaced; try again in a moment");
		const { otp, expiresAt } = deps.relay.devices.createPairing(typeof body?.deviceName === "string" ? body.deviceName : undefined, { relay: deps.relay.remote === true });
		deps.relay.demand.sync(); // 有了配对码：现在才连中继，等手机来（码过期没人用就再断开）
		// lan=（B8）：手机在家时直接在局域网上走同一套加密，不必绕中继
		const uri = buildPairingUri({ relays: deps.relay.remote === true ? deps.relay.urls : [], roomId: deps.relay.identity.roomId, pcPub: deps.relay.identity.x.pub, otp, name: deps.relay.name, lan: lanNoiseUrls() });
		const qr = await QRCode.toDataURL(uri, { width: 512, margin: 1, errorCorrectionLevel: "M" });
		// 本机公钥指纹：手机配对时会显示同一串数字（算法见 App 的
		// lib/relay/fingerprint.dart，两边都是 sha256 前 8 字节的十六进制）。
		// 桌面面板把它印在二维码下面，用户才能真的「核对」而不是点一下继续。
		const fingerprint = pairingFingerprintOf(deps.relay.identity.x.pub);
		// 二维码里没有任何长期秘密：一次性配对码 5 分钟内有效、只能用一次；电脑的公钥本来就不是秘密。
		sendJson(res, 200, { ok: true, uri, qr, fingerprint, expiresAt }, { "cache-control": "no-store" });
		return;
	}
	if (rest === "/relay/revoke") {
		if (requirePost(method, res)) return;
		const gate = localDesktopGate(req);
		if (!gate.ok) return error(res, 403, gate.code, gate.detail);
		if (!deps.relay) return error(res, 409, "relay-disabled", "未启用中继");
		const body = await readJson(req, res, 1024);
		if (body === undefined) return;
		if (typeof body?.id !== "string" || body.id === "") return error(res, 400, "bad-request", "缺少设备 id");
		if (deps.relay.rotating) return error(res, 409, "relay-rotating", "正在更换中继密钥，请稍后再试 / the relay key is being replaced; try again in a moment");
		if (!deps.relay.devices.list().some((d) => d.id === body.id)) return sendJson(res, 200, { ok: true, revoked: false });
		// T-62 (E11): a revoked phone may still hold the access token and the PC's relay key.
		// Rotate both, so it cannot reach this PC again by either path.
		// - The relay identity (new keys, new room). Every other phone pinned the old key, so its
		//   record goes too and it pairs again.
		// - The access token, when it is auto-managed (@auto). A token from the owner's config
		//   is theirs to change: say so instead.
		// T-62 fix, sequencing: no pairing during the rotation (a code shown with the old key would
		// pair against it); every phone is kicked first and the connector keeps the room open until
		// the relay confirms each close (guest-close), so phones see 4401 "revoked", not 4503
		// "PC offline". Only then is the identity replaced. Whether to reconnect stays with the
		// on-demand logic (T-11): with nothing paired it stays in standby.
		const result = { ok: true, revoked: false, relayKeyRotated: false, tokenRotated: false, repairRequired: 0 };
		deps.relay.rotating = true;
		try {
			deps.relay.devices.cancelPairings();
			result.revoked = deps.relay.devices.revoke(body.id);
			for (const device of deps.relay.devices.list()) {
				if (deps.relay.devices.revoke(device.id)) result.repairRequired += 1;
			}
			deps.relay.demand?.sync();
			const acknowledged = await deps.relay.connector.settled();
			if (!acknowledged) ctx.logger.warn("mobile-remote: the relay did not confirm every disconnect in time; rotating anyway");
			deps.relay.connector.stop(); // normally already stopped by the on-demand logic
			// Keep the old room answering "pair again" (4401) for a while (T-62 fix).
			const until = Date.now() + RETIRED_ROOM_MS;
			retireIdentity(join(mobileRemoteStateDir(), "relay"), deps.relay.identity, until);
			openRetiredRoom({ identity: deps.relay.identity, until });
			const next = rotateIdentity(join(mobileRemoteStateDir(), "relay"));
			deps.relay.connector.identity = next;
			deps.relay.identity = next;
			result.relayKeyRotated = true;
			if (deps.relay.demand) deps.relay.demand.sync();
			else deps.relay.connector.start();
		} catch (err) {
			ctx.logger.warn(`mobile-remote: relay key rotation after revoke failed: ${err?.message ?? err}`);
		} finally {
			deps.relay.rotating = false;
		}
		if (tokenInfo.auto) {
			try {
				config.authToken = rotateAuthToken().token;
				result.tokenRotated = true;
				// T-62 fix: a stream opened with the old token would keep delivering events,
				// approvals and notifications to the revoked phone. End every token stream; the
				// phones that still have the new token reconnect.
				for (const conn of [...connections]) if (conn.dshVia === "token") dropConn(conn);
			} catch (err) {
				ctx.logger.warn(`mobile-remote: access token rotation after revoke failed: ${err?.message ?? err}`);
			}
		} else if (authEnabled) {
			result.tokenRotationSkipped = "configured";
			ctx.logger.warn(
				"mobile-remote: a device was revoked; change authToken in your config, it may still be on that phone / 已撤销设备：请在配置里更换 authToken，旧口令可能还在那台手机上",
			);
		}
		sendJson(res, 200, result);
		return;
	}
	miss.now = true;
	return NOT_HANDLED;
}
