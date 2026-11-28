/**
 * 按需连接中继（T-11）。
 *
 * 以前只要 relay.enabled 为 true（默认），插件一启动就连上公共中继——哪怕这台电脑从来没配对过手机。
 * 那条连接没有任何用处（没有已配对设备、也没有有效的配对码时，谁都进不来），却让每一台装了插件的
 * 电脑都常驻一条到我们服务器的连接：成本随安装量增长，隐私文本也没法说「不配对就不联网」。
 *
 * 现在的规则：**只有在「有人可能进得来」的时候才连**——
 *   · 已经有至少一台经中继配对的手机；或
 *   · 用户刚在桌面上要了一个配对码（5 分钟内有效）。
 * 两个条件都不成立就断开：全新安装不产生任何中继连接；撤销最后一台设备、配对码过期没人用，也会断开。
 *
 * T-71 (C-04): only phones and codes **for remote access** count. A phone paired with the desktop's
 * default QR (encrypted LAN only, no relay in the link) never uses the relay, so it must not keep
 * this PC on our relay around the clock (cost, and the PC's IP and uptime seen by us for a user
 * who never asked for remote access). See `relay` in ./devices.js.
 *
 * 这个模块只做「该不该连」的判断，连接本身仍由 RelayConnector 负责（重连、心跳、会话）。
 */

/**
 * @param {{ connector: { start():void, stop():void },
 *           devices: { list():unknown[], pendingPairings():number, pairingExpiry():number, onRevoke(fn:()=>void):()=>void },
 *           log?: (m:string)=>void, now?: ()=>number,
 *           setTimer?: typeof setTimeout, clearTimer?: typeof clearTimeout }} o
 */
export function createRelayDemand({ connector, devices, log = () => {}, now = Date.now, setTimer = setTimeout, clearTimer = clearTimeout }) {
	let enabled = false; // 插件是否在运行（effect 生效期间）
	let active = false; // 连接器是否被我们启动了
	let timer = null;

	const paired = () => (typeof devices.relayPaired === "function" ? devices.relayPaired() : devices.list().length) > 0;
	const wanted = () => paired() || devices.pendingPairings({ relay: true }) > 0;
	const disarm = () => {
		if (timer) clearTimer(timer);
		timer = null;
	};

	/** 对一下表：该连就连，不该连就断。可以随便多调。返回当前是否在连。 */
	const sync = () => {
		disarm();
		if (!enabled) return active;
		const want = wanted();
		if (want && !active) {
			active = true;
			connector.start();
			log(paired() ? "relay: 有已配对的手机，连接中继" : "relay: 已生成配对码，连接中继等待手机");
		} else if (!want && active) {
			active = false;
			connector.stop();
			log("relay: 没有已配对的手机，也没有有效的配对码，已断开中继");
		}
		// 只靠配对码撑着的连接：最后一个码过期后再对一次表（码被用掉 → 有设备了 → 继续连着）
		if (active && !paired()) {
			timer = setTimer(sync, Math.max(1_000, devices.pairingExpiry({ relay: true }) - now() + 1_000));
			timer.unref?.();
		}
		return active;
	};

	// 撤销设备：连接器先踢掉它的会话（它的监听器注册在前），这里再看还需不需要连着
	const unsubscribe = devices.onRevoke(() => sync());

	return {
		sync,
		wanted,
		get active() {
			return active;
		},
		/** 插件启动：开始按需连接。 */
		start() {
			enabled = true;
			return sync();
		},
		/** 插件停止 / 重载：断开，并且在下一次 start() 之前不再连接。 */
		stop() {
			enabled = false;
			disarm();
			if (active) {
				active = false;
				connector.stop();
			}
		},
		dispose() {
			this.stop();
			unsubscribe();
		},
	};
}
