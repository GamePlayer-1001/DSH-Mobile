/**
 * P2P data channel transport, PC side (T-43). Experimental, off by default (`p2p.enabled`).
 *
 * The phone opens a signal connection (T-26, ./signal.js), sends an `offer`; this module answers with
 * a WebRTC peer built on `werift` (pure JS, a regular dependency since 3.4.1 (the desktop app's plugin page refuses non-plugin packages, so an optional peer was out of reach for its users); loaded only when p2p is enabled),
 * and trickles ICE both ways over the same Noise-encrypted signal connection. Nothing about the offer,
 * the answer or the candidates is ever logged, and none of it reaches the relay in the clear.
 *
 * When the DataChannel (label "dsh", ordered, reliable) opens, it is handed to
 * `connector.acceptDirect()` through a tiny WebSocket-shaped adapter: from there on it is exactly the
 * LAN path (T-25): a fresh Noise IK handshake over the channel (DTLS alone is not trusted), the same
 * device check (an unknown device is dropped without an answer), the same mux and the same HTTP replay.
 * The first thing on the channel is a text frame `{"t":"hello","host":true}`; the phone starts its
 * Noise handshake when it sees it, then everything is binary.
 *
 * Signal message shapes used (see ./signal.js for the envelope):
 *   offer  {sdp, ice?}                 phone → PC, a data-channel-only SDP; `ice` = STUN/TURN servers to use
 *                                      as well (T-48: a subscriber's short-lived TURN credentials)
 *   answer {sdp}                       PC → phone, SDP without candidates (they are trickled)
 *   ice    {cand:{candidate,sdpMid,sdpMLineIndex}|null}   both ways, null = end of candidates
 *   bye                                either side: no P2P (PC: werift missing / busy / failed)
 */
import { registerFeature } from "../protocol.js";

export const P2P_LABEL = "dsh";
export const DEFAULT_STUN = Object.freeze(["stun:stun.cloudflare.com:3478"]);
/** Keep well under the 48-frame signal budget: handshake 1 + answer 1 + candidates + end + bye. */
export const MAX_LOCAL_CANDIDATES = 24;
export const P2P_TIMING = Object.freeze({ openMs: 15_000, maxPeers: 4, stunGatherSec: 3 });

const loadWerift = () => import("werift");

/**
 * The host name to send as SNI for TURN over TLS (T-48): the first `turns:` URL's host, unless it is an IP.
 * werift opens TURN/TLS with Node's tls.connect, which sends no SNI unless told; the Hong Kong node shares port 443
 * between the relay and coturn and picks by that name (relay/hk/haproxy.cfg). werift takes one name for all TLS
 * TURN servers, which is what dsh-cloud issues (one `turns:` host).
 */
export function turnTlsServername(iceServers) {
	for (const s of iceServers) {
		for (const u of typeof s?.urls === "string" ? [s.urls] : (s?.urls ?? [])) {
			const m = /^turns:([^:?/\[\]]+)/i.exec(u);
			if (m && !/^[\d.]+$/.test(m[1])) return m[1].toLowerCase();
		}
	}
	return undefined;
}

/** A WebSocket-shaped view of a DataChannel — only what DirectLink in ./connector.js uses. */
export class ChannelSocket {
	constructor(channel, { onClose } = {}) {
		this.channel = channel;
		this.readyState = 1;
		this.handlers = { message: [], close: [] };
		this.onClose = onClose;
		channel.onMessage.subscribe((data) => {
			if (this.readyState === 1) for (const h of this.handlers.message) h(typeof data === "string" ? data : new Uint8Array(data));
		});
		channel.stateChanged.subscribe((s) => {
			if (s === "closed" || s === "closing") this.#closed(1006);
		});
	}
	on(type, fn) {
		this.handlers[type]?.push(fn);
	}
	send(data) {
		if (this.readyState !== 1) return false;
		try {
			this.channel.send(typeof data === "string" ? data : Buffer.from(data));
			return true;
		} catch {
			return false;
		}
	}
	close(code = 1000) {
		if (this.readyState !== 1) return;
		this.#closed(code);
		try {
			this.channel.close();
		} catch {
			/* already closed */
		}
	}
	#closed(code) {
		if (this.readyState === 3) return;
		this.readyState = 3;
		for (const h of this.handlers.close) h(code);
		this.onClose?.(code);
	}
}

class Attempt {
	constructor(host, peer) {
		this.host = host;
		this.peer = peer;
		this.deviceId = peer.deviceId;
		this.pc = null;
		this.opened = false;
		this.disposed = false;
		this.answerSent = false;
		this.pending = [];
		this.sent = 0;
		this.chain = Promise.resolve();
		this.timer = setTimeout(() => {
			if (!this.opened) this.dispose("no data channel in time");
		}, host.timing.openMs);
		this.timer.unref?.();
	}
	/** Operations run one after another: an `ice` that arrives while the offer is still being handled waits. */
	run(fn) {
		this.chain = this.chain.then(() => (this.disposed ? undefined : fn())).catch((err) => this.fail(err));
		return this.chain;
	}
	fail(err) {
		this.host.log(`p2p: 失败（${err?.name ?? "error"}）`); // the error text is left out on purpose
		this.bye();
		this.dispose("error");
	}
	bye() {
		try {
			this.peer.send({ k: "bye" });
		} catch {
			/* signal connection already gone */
		}
	}
	async offer(sdp, werift, extraIce = []) {
		const { RTCPeerConnection } = werift;
		const iceServers = [...this.host.iceServers, ...extraIce];
		const servername = turnTlsServername(iceServers);
		const pc = (this.pc = new RTCPeerConnection({ iceServers, stunGatherTimeout: this.host.timing.stunGatherSec, iceUseDefaultStunServer: false, ...(servername ? { turnTlsOptions: { servername } } : {}) }));
		pc.onIceCandidate.subscribe((c) => this.#local(c));
		pc.connectionStateChange.subscribe((s) => {
			if (s === "failed" || s === "closed") this.dispose(`connection ${s}`);
		});
		pc.onDataChannel.subscribe((ch) => this.#channel(ch));
		await pc.setRemoteDescription({ type: "offer", sdp });
		const answer = await pc.createAnswer();
		pc.setLocalDescription(answer).catch((err) => this.fail(err)); // not awaited: it waits for STUN gathering
		this.peer.send({ k: "answer", sdp: answer.sdp });
		this.answerSent = true;
		for (const c of this.pending.splice(0)) this.#local(c);
	}
	async remoteCandidate(cand) {
		if (!this.pc || cand === null) return;
		await this.pc.addIceCandidate(cand);
	}
	#local(c) {
		if (this.disposed) return;
		if (!this.answerSent) return void this.pending.push(c);
		if (c === undefined || c === null) return void this.peer.send({ k: "ice", cand: null });
		if (this.sent >= MAX_LOCAL_CANDIDATES) return;
		this.sent++;
		const { candidate, sdpMid, sdpMLineIndex } = c.toJSON ? c.toJSON() : c;
		this.peer.send({ k: "ice", cand: { candidate, sdpMid, sdpMLineIndex } });
	}
	#channel(ch) {
		if (ch.label !== P2P_LABEL || this.channel) return void ch.close();
		this.channel = ch;
		const start = () => {
			if (this.opened || this.disposed) return;
			this.opened = true;
			clearTimeout(this.timer);
			const sock = new ChannelSocket(ch, { onClose: () => this.dispose("channel closed") });
			const link = this.host.connector.acceptDirect(sock, { ip: "p2p" });
			if (!link) this.dispose("busy");
			else this.host.log("p2p: 数据通道已建立，开始 Noise 握手");
		};
		if (ch.readyState === "open") start();
		else ch.stateChanged.subscribe((s) => s === "open" && start());
	}
	dispose(reason = "closed") {
		if (this.disposed) return;
		this.disposed = true;
		clearTimeout(this.timer);
		if (this.host.attempts.get(this.deviceId) === this) this.host.attempts.delete(this.deviceId);
		const pc = this.pc;
		this.pc = null;
		Promise.resolve(pc?.close()).catch(() => {});
		this.host.log(`p2p: 结束（${reason}）`);
	}
}

export class P2pHost {
	/**
	 * @param {{ connector:object, importer?:()=>Promise<object>, stun?:string[], log?:(m:string)=>void, timing?:object,
	 *           feature?:boolean }} o  `feature` = register `p2p` in lib/protocol.js once werift loaded (default true).
	 */
	constructor({ connector, importer = loadWerift, stun = DEFAULT_STUN, log = () => {}, timing = {}, feature = true }) {
		this.connector = connector;
		this.importer = importer;
		this.iceServers = stun.length > 0 ? [{ urls: [...stun] }] : [];
		this.log = log;
		this.timing = { ...P2P_TIMING, ...timing };
		this.useFeature = feature;
		this.werift = null;
		this.attempts = new Map();
		this.unsubscribe = null;
		this.unregister = null;
		this.loading = null;
	}
	/** Loads werift (once) in the background; `p2p` becomes a plugin feature only when that worked. */
	start() {
		if (this.unsubscribe) return this.loading;
		this.unsubscribe = this.connector.onSignal((e) => this.#event(e));
		this.loading = this.#load().then((ok) => {
			if (ok && this.unsubscribe && this.useFeature && !this.unregister) this.unregister = registerFeature("p2p");
			return ok;
		});
		return this.loading;
	}
	stop() {
		this.unsubscribe?.();
		this.unsubscribe = null;
		this.unregister?.();
		this.unregister = null;
		for (const a of [...this.attempts.values()]) a.dispose("stopped");
	}
	get available() {
		return this.werift !== null;
	}
	async #load() {
		if (this.werift) return true;
		try {
			const mod = await this.importer();
			if (typeof mod?.RTCPeerConnection !== "function") throw new Error("no RTCPeerConnection");
			this.werift = mod;
			return true;
		} catch (err) {
			this.log(`p2p: werift 不可用，P2P 关闭：${err?.code ?? err?.message ?? err}`);
			return false;
		}
	}
	#event(e) {
		if (e.type === "close") {
			const a = this.attempts.get(e.deviceId);
			if (a && !a.opened) a.dispose("signal closed");
			return;
		}
		if (e.type !== "message") return;
		const { msg, peer, deviceId } = e;
		if (msg.k === "offer") return void this.#offer(deviceId, peer, msg.sdp, msg.ice);
		const a = this.attempts.get(deviceId);
		if (!a) return;
		if (msg.k === "ice") a.run(() => a.remoteCandidate(msg.cand));
		else if (msg.k === "bye" && !a.opened) a.dispose("bye");
	}
	async #offer(deviceId, peer, sdp, ice = []) {
		this.attempts.get(deviceId)?.dispose("replaced by a new offer");
		if (this.attempts.size >= this.timing.maxPeers) return void peer.send({ k: "bye" });
		const a = new Attempt(this, { ...peer, deviceId });
		this.attempts.set(deviceId, a);
		if (!(await this.#load())) {
			a.bye();
			return a.dispose("werift unavailable");
		}
		a.run(() => a.offer(sdp, this.werift, ice));
	}
}
