// DSH Mobile Remote — 桌面 GUI 客户端模块
// 在 dsh 设置页注册"连接移动端设备"页：显示供手机 App 扫码连接的二维码。
//
// 打包形态：window.__ModuleLoader__.load({ id, factory })（dsh-client-modules 约定）。
// 手写 React.createElement（无 JSX/构建链），依赖由 dsh 客户端运行时提供。
// 数据来源：POST /m/api/relay/pairing {mode:"lan"}（默认二维码：局域网加密配对，T-71）与
// GET /m/api/qr-config（旧版 App 用的不加密二维码：地址+口令）。两者都仅限电脑本机桌面访问。

window.__ModuleLoader__.load({
	// 必须与 package.json 的 name 逐字相同：宿主按包名等待这个 id 注册，对不上就报
	// "loaded without registering …"、设置页整块不显示（test/package-manifest.test.mjs 守着这条）。
	id: "@dsh-mobile/mobile-remote",
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;

		var react = require("react");
		var jsxRuntime = require("react/jsx-runtime");

		var useState = react.useState;
		var useEffect = react.useEffect;

		/** 所需服务：slots（设置页 slot 注册）。 */
		exports.inject = ["slots"];

		var QR_CONFIG = "/m/api/qr-config";

		function toast(text) {
			var el = document.getElementById("dsh-mr-toast");
			if (!el) {
				el = document.createElement("div");
				el.id = "dsh-mr-toast";
				el.style.cssText =
					"position:fixed;left:50%;bottom:48px;transform:translateX(-50%);" +
					"background:rgba(31,35,41,.92);color:#fff;border-radius:999px;" +
					"padding:8px 16px;font-size:13px;z-index:9999;opacity:0;" +
					"transition:opacity .2s;pointer-events:none;";
				document.body.appendChild(el);
			}
			el.textContent = text;
			el.style.opacity = "1";
			clearTimeout(el._h);
			el._h = setTimeout(function () {
				el.style.opacity = "0";
			}, 1600);
		}

		function fallbackCopy(text) {
			// 非安全上下文（http 局域网 IP）下 Clipboard API 不可用，用 textarea + execCommand 降级
			var ta = document.createElement("textarea");
			ta.value = text;
			ta.style.position = "fixed";
			ta.style.opacity = "0";
			document.body.appendChild(ta);
			ta.select();
			try {
				document.execCommand("copy");
			} catch (_) {
				/* 忽略 */
			}
			ta.remove();
		}

		function copyText(text) {
			var done = function () {
				toast("已复制");
			};
			if (navigator.clipboard && window.isSecureContext) {
				navigator.clipboard.writeText(text).then(
					done,
					function () {
						fallbackCopy(text);
						done();
					}
				);
			} else {
				fallbackCopy(text);
				done();
			}
		}

		/** 复制访问口令：60 秒后自动清空剪贴板（口令是唯一凭据，防其他应用读取；尽力而为）。 */
		function copyToken(token) {
			copyText(token);
			setTimeout(function () {
				try {
					if (navigator.clipboard && window.isSecureContext) {
						navigator.clipboard.readText().then(function (t) {
							if (t === token) navigator.clipboard.writeText("");
						});
					}
				} catch (_) {
					/* 非安全上下文等场景尽力而为 */
				}
			}, 60000);
		}

		/**
		 * 构造二维码载荷：`DSHREMOTE|<电脑地址（含挂载路径）>|<访问口令>`。
		 *
		 * 纯函数（不触碰 DOM/React），导出供回归测试直接调用。
		 *
		 * 为什么需要 withMount 判断（PR #32 / 蔡严庆，2026-10-04）：
		 * qr-config 响应的 urls **已自带挂载路径**——服务端 lib/index.js 的两条分支都拼了
		 * `${basePath}`（LAN 桥 `http://ip:3082/m`、回环 `http://ip:3080/m`）。旧实现在此处
		 * 再拼一次 mount，二维码里就成了 `/m/m`；App 端 `_pathOf()` 把整段路径原样当作请求
		 * 前缀，于是扫码连接一律 404（两种模式都中招，不只 LAN 桥）。
		 * 故：仅当目标 url 自身不含路径时才补 mount。
		 */
		function buildQrPayload(data) {
			var urls = Array.isArray(data && data.urls) ? data.urls : [];
			var mount = String((data && data.basePath) || "/m").replace(/\/+$/, "");
			var primary = urls.find(function (u) {
				return !String(u).includes("127.0.0.1");
			});
			var qrTarget = primary ?? urls[0] ?? "http://127.0.0.1:3080";
			var withMount = function (t) {
				try {
					var p = new URL(t).pathname.replace(/\/+$/, "");
					return p ? t : t + mount;
				} catch (e) {
					return t + mount;
				}
			};
			return "DSHREMOTE|" + withMount(qrTarget) + "|" + String((data && data.token) ?? "");
		}
		exports.buildQrPayload = buildQrPayload;

		// ── 远程访问（端到端加密中继）──────────────────────────────────────────────
		// 数据来自 /m/api/relay/*（与 qr-config 一样仅限电脑本机桌面访问）。下面这几个是不碰 DOM 的纯函数，
		// 导出供测试直接调用。

		var RELAY_API = "/m/api/relay";
		var LINK_LABELS = { online: "已连接", connecting: "连接中…", offline: "离线，自动重试中", idle: "待命（配对手机后才连接）" };

		/**
		 * 把 16 位十六进制指纹拆成 4 组 4 位，方便用户逐段和手机屏幕比对。
		 *
		 * 这里是一份内联实现——`lib/client.js` 被宿主当独立模块打包，不能 import
		 * 仓库里的其它文件。权威定义在 `lib/relay/fingerprint.js`，手机端对应
		 * `dsh-mobile-app/lib/relay/fingerprint.dart`；三处的分组方式必须逐字一致，
		 * 否则用户会看到两个不同的字符串而不敢连接。
		 * `test/pairing-fingerprint.test.mjs` 会对着共用模块校验这里的输出。
		 */
		function formatPairingFingerprint(hex) {
			var clean = String(hex || "").toLowerCase().replace(/[^0-9a-f]/g, "");
			if (clean.length !== 16) return String(hex || "");
			return [clean.slice(0, 4), clean.slice(4, 8), clean.slice(8, 12), clean.slice(12, 16)].join(" ");
		}

		/** 中继连接状态的中文说明。 */
		function relayLinkLabel(link) {
			var base = LINK_LABELS[link && link.state] || "未知";
			return link && link.state === "offline" && link.lastError ? base + "（" + link.lastError + "）" : base;
		}
		/** 配对码剩余时间 → "4:59"；已过期返回 null。 */
		function formatCountdown(ms) {
			if (!(ms > 0)) return null;
			var total = Math.ceil(ms / 1000);
			var sec = total % 60;
			return Math.floor(total / 60) + ":" + (sec < 10 ? "0" : "") + sec;
		}
		/** 「N 分钟前」。 */
		function relativeTime(ts, now) {
			if (!ts) return "从未连接";
			var s = Math.max(0, Math.round((now - ts) / 1000));
			if (s < 60) return "刚刚";
			if (s < 3600) return Math.floor(s / 60) + " 分钟前";
			if (s < 86400) return Math.floor(s / 3600) + " 小时前";
			return Math.floor(s / 86400) + " 天前";
		}
		/** 未启用时给用户的配置片段。 */
		var RELAY_SNIPPET = [
			"- insert:",
			"    - id: mobile-remote",
			"      name: dsh-mobile-remote",
			"      config:",
			"        relay:",
			"          enabled: true",
			"          urls:",
			"            - wss://<你部署的中继域名>",
		].join("\n");
		/**
		 * 中继 3.2.6 起默认允许使用（随包补丁与 schema 默认值都指向 wss://dsh.claud.ing），面板正常出现；
		 * 电脑只在配对过手机之后才真的去连（没配对时连接状态显示「待命」）。
		 * 如果用户显式关闭中继（relay.enabled: false），默认不展示（advertiseWhenOff=false）；
		 * 要恢复「未启用 → 怎么启用」的引导，把它改成 true。做成对象是为了测试可以切换；生产代码只读。
		 */
		var relayUi = { advertiseWhenOff: false };
		exports.relayLinkLabel = relayLinkLabel;
		exports.formatCountdown = formatCountdown;
		exports.relativeTime = relativeTime;
		exports.formatPairingFingerprint = formatPairingFingerprint;
		exports.RELAY_SNIPPET = RELAY_SNIPPET;
		exports.relayUi = relayUi;

		/** 调用中继管理端点；失败时抛出带 .code 的 Error（detail 优先作为文案）。 */
		function relayCall(path, method, body) {
			return fetch(RELAY_API + path, {
				method: method,
				headers: { accept: "application/json", "content-type": "application/json" },
				cache: "no-store",
				body: body === undefined ? undefined : JSON.stringify(body),
			}).then(function (res) {
				return res
					.json()
					.catch(function () {
						return {};
					})
					.then(function (json) {
						if (!res.ok || json.ok === false) {
							var err = new Error(String(json.detail || json.error || "HTTP " + res.status));
							err.code = json.error;
							throw err;
						}
						return json;
					});
			});
		}

		// ── 版式：三张卡片（局域网配对 / 远程配对 / 已连接设备）────────────────────────────────────────
		// 表面只留要紧的字；解释性的句子都收进每张卡片底部的「说明」（<details>，展开前不占地方）。
		// 颜色全部走宿主的 --dsw-alias-* 变量（浅色 / 深色主题都由宿主切换）；卡片的底色与描边和
		// DSH 自己的设置卡片一致（settings-card-fill / settings-card-stroke）。
		// 宽度够（≥ 两张 260px）时前两张并排，否则上下排列；「已连接设备」总是占满一行。
		var E = jsxRuntime.jsx;
		var MONO = "ui-monospace,SFMono-Regular,Menlo,Consolas,monospace";
		var CSS = [
			".dshmr{display:flex;flex-direction:column;gap:12px;padding:4px 0 16px;color:var(--dsw-alias-label-primary);font-size:13px;line-height:1.5}",
			".dshmr-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(260px,1fr));gap:12px}",
			".dshmr-card{display:flex;flex-direction:column;gap:12px;min-width:0;padding:14px 16px;border:.5px solid var(--dsw-alias-settings-card-stroke,rgba(128,128,128,.25));background:var(--dsw-alias-settings-card-fill,transparent);border-radius:var(--dsw-radius-xl,12px)}",
			".dshmr-lan{order:1}.dshmr-remote{order:2}.dshmr-legacy{order:3}.dshmr-devices{order:4}",
			".dshmr-wide,.dshmr-legacy,.dshmr-devices{grid-column:1/-1}",
			".dshmr-grid:not(:has(.dshmr-remote)) .dshmr-lan{grid-column:1/-1}",
			".dshmr-head{display:flex;align-items:center;gap:8px;min-height:22px}",
			".dshmr-title{font-size:14px;line-height:22px;font-weight:500}",
			".dshmr-count{color:var(--dsw-alias-label-tertiary);font-weight:400;margin-left:2px}",
			".dshmr-tag{margin-left:auto;flex:none;padding:1px 7px;border:.5px solid var(--dsw-alias-border-l3,rgba(128,128,128,.3));border-radius:6px;font-size:11.5px;line-height:17px;color:var(--dsw-alias-label-secondary);font-variant-numeric:tabular-nums;white-space:nowrap}",
			".dshmr-tag-plain{margin-left:0}",
			".dshmr-chip{display:inline-flex;align-items:center;gap:5px;flex:none;margin-left:auto;padding:1px 8px;border-radius:999px;font-size:12px;line-height:18px;white-space:nowrap;background:color-mix(in srgb,currentColor 12%,transparent)}",
			".dshmr-chip::before{content:'';width:6px;height:6px;border-radius:50%;background:currentColor}",
			".dshmr-ok{color:var(--dsw-alias-state-success-primary,#30a46c)}",
			".dshmr-busy{color:var(--dsw-alias-state-warn-primary,#f5a623)}",
			".dshmr-bad{color:var(--dsw-alias-state-error-primary,#e5484d)}",
			".dshmr-idle{color:var(--dsw-alias-label-secondary,#888)}",
			".dshmr-qr{display:flex;flex-direction:column;align-items:center;gap:10px}",
			".dshmr-qr img{box-sizing:border-box;width:200px;height:200px;padding:8px;border-radius:12px;background:#fff;border:.5px solid var(--dsw-alias-border-l2,rgba(0,0,0,.1))}",
			".dshmr-fp{display:flex;flex-direction:column;align-items:center;gap:1px}",
			".dshmr-cap{font-size:12px;color:var(--dsw-alias-label-tertiary)}",
			".dshmr-fp-v{font-family:" + MONO + ";font-size:14px;letter-spacing:1px;color:var(--dsw-alias-label-primary);user-select:all}",
			".dshmr-actions{display:flex;flex-wrap:wrap;align-items:center;justify-content:center;gap:8px 10px}",
			".dshmr-btn{flex:none;padding:4px 12px;border-radius:8px;border:.5px solid var(--dsw-alias-border-l3,rgba(128,128,128,.35));background:none;cursor:pointer;font:inherit;font-size:12px;color:inherit}",
			".dshmr-btn:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.1))}",
			".dshmr-btn:disabled{opacity:.5;cursor:default}",
			".dshmr-primary{padding:6px 18px;font-size:13px;border-color:transparent;background:var(--dsw-alias-button-primary-fill,#4d6bfe);color:var(--dsw-alias-label-primary-foreground,#fff)}",
			".dshmr-primary:hover{background:var(--dsw-alias-button-primary-fill,#4d6bfe);filter:brightness(1.08)}",
			".dshmr-quiet{margin-left:4px;border-color:transparent;color:var(--dsw-alias-label-tertiary)}",
			".dshmr-quiet:hover{color:var(--dsw-alias-state-error-primary,#e5484d);background:var(--dsw-alias-interactive-bg-hover-danger,rgba(229,72,77,.08))}",
			".dshmr-link{align-self:center;padding:0;border:0;background:none;cursor:pointer;font:inherit;font-size:12px;color:var(--dsw-alias-label-tertiary)}",
			".dshmr-link:hover{color:var(--dsw-alias-label-secondary);text-decoration:underline}",
			".dshmr-folds{margin-top:auto;display:flex;flex-direction:column;gap:4px}",
			".dshmr-help{font-size:12px}",
			".dshmr-help summary,.dshmr-fold-btn{display:inline-flex;align-items:center;gap:5px;padding:0;border:0;background:none;font:inherit;font-size:12px;cursor:pointer;list-style:none;color:var(--dsw-alias-label-tertiary);user-select:none}",
			".dshmr-help summary::-webkit-details-marker{display:none}",
			".dshmr-help summary::before,.dshmr-fold-btn::before{content:'';width:5px;height:5px;margin:0 2px 0 1px;border-right:1.5px solid currentColor;border-bottom:1.5px solid currentColor;transform:rotate(-45deg);transition:transform .15s}",
			".dshmr-help[open] summary::before,.dshmr-fold-btn[aria-expanded=true]::before{transform:rotate(45deg)}",
			".dshmr-help summary:hover,.dshmr-help[open] summary,.dshmr-fold-btn:hover{color:var(--dsw-alias-label-secondary)}",
			".dshmr-help-body{margin-top:6px;line-height:1.65;color:var(--dsw-alias-label-secondary)}",
			".dshmr-help-body p{margin:0 0 4px}",
			".dshmr-help-body .dshmr-kv{display:flex;flex-wrap:wrap;gap:0 8px;margin:0 0 4px}",
			".dshmr-help-body .dshmr-box{margin:0 0 6px}",
			".dshmr-chip-time{margin-left:0;color:var(--dsw-alias-label-secondary);font-variant-numeric:tabular-nums}",
			".dshmr-chip-time::before{display:none}",
			".dshmr-fpline{display:flex;align-items:baseline;gap:8px}",
			".dshmr-rows{display:flex;flex-direction:column}",
			".dshmr-row{display:flex;flex-wrap:wrap;align-items:center;gap:4px 8px;min-width:0;padding:9px 0;border-top:.5px solid var(--dsw-alias-border-l2,rgba(128,128,128,.18))}",
			".dshmr-row:first-child{border-top:0;padding-top:2px}",
			".dshmr-node{min-width:0;flex:1 1 auto;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}",
			".dshmr-url{font-family:" + MONO + ";font-size:12px;word-break:break-all;color:var(--dsw-alias-label-secondary)}",
			".dshmr-name{font-size:13.5px;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}",
			".dshmr-when{margin-left:auto;font-size:12px;color:var(--dsw-alias-label-tertiary);white-space:nowrap}",
			".dshmr-empty{padding:10px 0 4px;font-size:12.5px;color:var(--dsw-alias-label-tertiary);text-align:center}",
			".dshmr-center{display:flex;flex-direction:column;align-items:center;gap:8px;padding:6px 0}",
			".dshmr-note{font-size:12.5px;line-height:1.6;color:var(--dsw-alias-label-secondary)}",
			".dshmr-box{padding:9px 12px;border-radius:8px;font-size:12.5px;line-height:1.6}",
			".dshmr-box-warn{background:rgba(245,166,35,.12);border:1px solid rgba(245,166,35,.45)}",
			".dshmr-box-err{background:rgba(229,72,77,.12);border:1px solid rgba(229,72,77,.4);color:var(--dsw-alias-state-error-primary,#e5484d)}",
			".dshmr-pre{margin:0;padding:10px 12px;border-radius:8px;background:rgba(128,128,128,.12);font-size:12px;overflow-x:auto}",
			".dshmr-sub{font-size:13px;font-weight:500;margin-top:4px}",
		].join("\n");

		/** 卡片：标题行（标题 + 右侧的状态/计数）、正文、底部的折叠项（folds：fold() 或 legacy 按钮）。 */
		function card(cls, title, headExtra, body, folds, key) {
			return E(
				"section",
				{
					className: "dshmr-card " + cls,
					children: [E("div", { className: "dshmr-head", children: [E("div", { className: "dshmr-title", children: title }, "t")].concat(headExtra || []) }, "head")]
						.concat(body)
						.concat(folds && folds.length ? [E("div", { className: "dshmr-folds", children: folds }, "folds")] : []),
				},
				key
			);
		}
		/**
		 * 折叠项：卡片表面只露出一个短标题（summary），点开才看到说明、地址、错误原因。
		 * items：字符串（成段）或已经建好的元素，可以混排。
		 */
		function fold(title, items, key) {
			var paras = (Array.isArray(items) ? items : [items]).filter(function (p) { return p !== null && p !== undefined && p !== ""; });
			return E(
				"details",
				{
					className: "dshmr-help",
					children: [
						E("summary", { children: title }, "s"),
						E("div", { className: "dshmr-help-body", children: paras.map(function (p, i) { return typeof p === "string" ? E("p", { children: p }, "p" + i) : p; }) }, "b"),
					],
				},
				key
			);
		}
		/** 公共中继的名字：两个及以上节点时让人分得清是哪一个（T-48：Cloudflare + 香港）。 */
		function relayNodeName(url) {
			var host = "";
			try {
				host = new URL(String(url).replace(/^wss?:/, "https:")).hostname;
			} catch (_) {
				return "";
			}
			if (host === "dsh.claud.ing") return "Cloudflare";
			if (/^hk[-.]/.test(host)) return "香港节点";
			return "";
		}
		/** 中继地址去掉 wss://，没有名字的节点就用它当名字。 */
		function relayHost(url) {
			return String(url || "").replace(/^wss?:\/\//, "").replace(/\/+$/, "");
		}
		/** 状态标签：短文案 + 色调。完整说明（含错误原因）仍是 relayLinkLabel。 */
		function relayChip(link) {
			var s = link && link.state;
			if (s === "online") return { text: "已连接", tone: "dshmr-ok" };
			if (s === "offline") return { text: "离线", tone: "dshmr-bad" };
			if (s === "idle") return { text: "待命", tone: "dshmr-idle" };
			if (s === "connecting") return { text: "连接中…", tone: "dshmr-busy" };
			return { text: "未知", tone: "dshmr-idle" };
		}
		exports.relayNodeName = relayNodeName;
		exports.relayChip = relayChip;

		/** 指纹：表面只有值（前面一个很小的「指纹」）；为什么要核对写在折叠的说明里。 */
		function fpLine(hex, key) {
			return E("div", { className: "dshmr-fpline", children: [
				E("span", { className: "dshmr-cap", children: "指纹" }, "l"),
				E("span", { className: "dshmr-fp-v", children: formatPairingFingerprint(hex) }, "f"),
			] }, key || "fp");
		}
		/** 剩余时间：只有一个「4:59」，含义在 title 与折叠说明里。 */
		function timeChip(countdown, title, key) {
			return E("span", { className: "dshmr-chip dshmr-chip-time", title: title, children: countdown }, key || "cd");
		}

		var LAN_HELP = [
			"配对后可以在手机上给 agent 发消息、看进度、收通知、审批决策。打开手机 App → 扫码连接 → 对准这个二维码。",
			"第一次配对时手机和电脑在同一个 Wi-Fi 下。连接全程加密，二维码里没有访问口令；同一 Wi-Fi 下数据不经过任何服务器，免费。手机离开后，电脑借助中继和它建立点对点直连（同样免费）。",
			"「指纹」是这台电脑的公钥指纹：手机配对时会显示同一串，一致再确认。",
			"二维码旁的时间是这个一次性配对码的剩余有效期：到期或有手机配对成功后自动换新。「复制配对链接」可以发到手机上，在 App 连接页粘贴使用。",
		];
		var REMOTE_HELP = [
			"手机不在同一个 Wi-Fi 时（4G/5G、公司或别人的网络）用它：电脑只向外连接中继，不开放端口、不用装 VPN；内容端到端加密，中继看不到。",
			"配对码只能用一次、5 分钟内有效（二维码旁的时间是剩余有效期）；二维码里没有长期口令。手机上会显示同一串「指纹」，一致再确认。",
			"通过我们的公共中继连接需要在手机 App 里订阅；同一个 Wi-Fi 下的连接一直免费。没有已配对的手机、也没有有效配对码时，电脑不连中继（显示「待命」）。",
		];
		var DEVICES_HELP = [
			"这里列出和这台电脑配对过的手机，时间是它最近一次连接。",
			"手机丢了或不再使用就撤销它：它会立即断开。",
			"为了让它彻底连不上，撤销时电脑会同时更换中继密钥和自动生成的访问口令：其余已配对的手机也要重新扫码配对。",
		];

		/**
		 * 「远程配对」与「已连接设备」两张卡片（返回 0–2 张，由外层的网格排版）。
		 * 未启用中继 → 不显示远程配对；启用了 → 中继连接状态、生成一次性配对二维码；
		 * 已配对手机列表（可撤销）只要有手机或能配对就显示。
		 */
		function RelayPanel(props) {
			var onCredentialsChanged = props && typeof props.onCredentialsChanged === "function" ? props.onCredentialsChanged : function () {};
			var stateHook = useState({ status: "loading" });
			var st = stateHook[0];
			var setSt = stateHook[1];
			var pairingHook = useState(null);
			var pairing = pairingHook[0];
			var setPairing = pairingHook[1];
			var nowHook = useState(Date.now());
			var now = nowHook[0];
			var setNow = nowHook[1];
			var busyHook = useState(false);
			var busy = busyHook[0];
			var setBusy = busyHook[1];

			/** 读状态并刷新界面；成功返回状态对象，失败返回 null。 */
			function load() {
				return relayCall("/status", "GET").then(
					function (data) {
						setSt({ status: "ready", data: data });
						return data;
					},
					function (err) {
						setSt({ status: "error", message: String((err && err.message) || err) });
						return null;
					}
				);
			}
			useEffect(function () {
				var h = null;
				function tick() {
					return load().then(function (data) {
						// 中继没启用、局域网加密通道也没有：要改配置并重启 DSH 才会变，没必要再每 4 秒问一次。
						// 有局域网加密通道时继续轮询：新配对的手机要出现在「已连接设备」里。
						if (data && data.enabled === false && !data.lanNoise && h !== null) {
							clearInterval(h);
							h = null;
						}
					});
				}
				tick();
				h = setInterval(tick, 4000);
				return function () {
					if (h !== null) clearInterval(h);
				};
			}, []);
			// 配对二维码显示期间每秒刷新倒计时；到期自动收起。
			useEffect(
				function () {
					if (!pairing) return undefined;
					var h = setInterval(function () {
						setNow(Date.now());
					}, 1000);
					return function () {
						clearInterval(h);
					};
				},
				[pairing]
			);
			// 手机扫码成功 = 名单里多了一台设备 → 收起二维码（一次性码此时已作废）。
			useEffect(
				function () {
					if (!pairing || st.status !== "ready") return;
					var fresh = (st.data.devices || []).filter(function (d) {
						return pairing.knownIds.indexOf(d.id) < 0;
					});
					if (fresh.length > 0) {
						setPairing(null);
						toast("已配对：" + fresh[0].name);
					}
				},
				[st, pairing]
			);

			function createPairing() {
				setBusy(true);
				var known = ((st.status === "ready" && st.data.devices) || []).map(function (d) {
					return d.id;
				});
				relayCall("/pairing", "POST", {}).then(
					function (res) {
						setBusy(false);
						setNow(Date.now());
						setPairing({ uri: res.uri, qr: res.qr, fingerprint: res.fingerprint, expiresAt: res.expiresAt, knownIds: known });
					},
					function (err) {
						setBusy(false);
						toast("生成失败：" + String((err && err.message) || err));
					}
				);
			}
			function revoke(device) {
				// T-62：撤销会同时更换中继密钥和（自动生成的）访问口令，确认前把后果说清楚。
				var devices = (st.data && Array.isArray(st.data.devices)) ? st.data.devices : [];
				var others = Math.max(0, devices.length - 1);
				var ok = window.confirm(
					"撤销「" + device.name + "」？\n\n为了让这台手机彻底连不上这台电脑，会同时：\n" +
						"• 更换这台电脑的中继密钥：" + (others > 0 ? "其余 " + others + " 台已配对的手机也会断开，需要重新扫码配对；" : "以后配对要用新的二维码；") + "\n" +
						"• 更换访问口令（自动生成的口令）：局域网里连着的手机会断开，需要用新二维码重新连接。如果口令是你在配置里写的，插件不能替你换，请自己更换。"
				);
				if (!ok) return;
				relayCall("/revoke", "POST", { id: device.id }).then(
					function (res) {
						var parts = ["已撤销「" + device.name + "」"];
						if (res && res.repairRequired > 0) parts.push("另有 " + res.repairRequired + " 台手机需要重新扫码配对");
						if (res && res.tokenRotated) parts.push("访问口令已更换，请用新的二维码重新连接");
						else if (res && res.tokenRotationSkipped === "configured") parts.push("访问口令是你在配置里写的，请尽快自己更换");
						if (res && res.relayKeyRotated === false) parts.push("中继密钥更换失败，请查看日志");
						toast(parts.join("；"));
						load();
						onCredentialsChanged(); // 口令与二维码已变：重新读取，免得继续显示扫了会 401 的旧码
					},
					function (err) {
						toast("撤销失败：" + String((err && err.message) || err));
					}
				);
			}

			function deviceRow(d) {
				// 注意：这里刻意不显示「设备指纹」。
				// 手机配对时核对的是**电脑**的公钥（配对链接里的 pk），
				// 而 d.id 是**手机**公钥的指纹——两者不是同一个东西，
				// 摆在一起会让人以为能互相对照，比不显示更糟。
				// 电脑侧要展示的是自己的公钥指纹，见「局域网配对」卡片里的「本机指纹」。
				return E(
					"div",
					{
						className: "dshmr-row",
						children: [
							E("span", { className: "dshmr-name", title: d.via === "lan" ? d.name + "（仅局域网）" : d.name, children: d.name }, "n"),
							// T-71: phones paired with the default QR only use the LAN (the relay is never on for them).
							// Said in the tooltip and in the card's fold, not as a tag on every row.
							E("span", { className: "dshmr-when", title: "最近一次连接", children: relativeTime(d.lastSeen, now) }, "w"),
							E("button", { className: "dshmr-btn dshmr-quiet", onClick: function () { revoke(d); }, children: "撤销" }, "x"),
						],
					},
					"d:" + d.id
				);
			}
			function devicesCard(devices) {
				var rows = devices.length === 0 ? [E("div", { className: "dshmr-empty", children: "还没有设备" }, "none")] : devices.map(deviceRow);
				var lanOnly = devices.filter(function (d) { return d.via === "lan"; }).map(function (d) { return d.name; });
				var helpItems = (devices.length === 0 ? ["在手机 App 里扫上面的配对二维码，配对好的手机会出现在这里。"] : [])
					.concat(lanOnly.length ? ["仅局域网：" + lanOnly.join("、") + "。这些手机是用局域网二维码配对的，只在同一个 Wi-Fi 下连接，不经过中继。"] : [])
					.concat(DEVICES_HELP);
				return card("dshmr-devices", ["已连接设备", E("span", { className: "dshmr-count", children: "（" + devices.length + "）" }, "c")], null, [E("div", { className: "dshmr-rows", children: rows }, "rows")], [fold("说明", helpItems, "help")], "devices");
			}
			var REMOTE_TITLE = "远程配对";

			// 还不知道中继有没有启用之前（加载中 / 读不到状态）也不露出卡片，免得没启用的人先闪一下「远程配对」
			if (st.status === "loading") return relayUi.advertiseWhenOff ? card("dshmr-remote", REMOTE_TITLE, [E("span", { className: "dshmr-chip dshmr-idle", children: "加载中…" }, "chip")], [], null, "remote") : null;
			if (st.status === "error") {
				if (!relayUi.advertiseWhenOff) return null;
				return card("dshmr-remote", REMOTE_TITLE, [E("span", { className: "dshmr-chip dshmr-bad", children: "无法读取" }, "chip")], [], [fold("原因", ["无法读取远程访问状态：" + st.message + "（只能在这台电脑的 DSH 桌面端管理）"], "why")], "remote");
			}
			var data = st.data;
			var devices = data.devices || [];
			// T-71: the relay is off but the encrypted LAN path is on. Phones paired on the LAN still
			// need a list and a way to revoke them; nothing about remote access is shown.
			if (!data.enabled && data.lanNoise && !relayUi.advertiseWhenOff) return devicesCard(devices);
			if (!data.enabled) {
				if (!relayUi.advertiseWhenOff) return null;
				return card(
					"dshmr-remote",
					REMOTE_TITLE,
					[E("span", { className: "dshmr-chip dshmr-idle", children: "未启用" }, "chip")],
					[E("div", { className: "dshmr-actions", children: E("button", { className: "dshmr-btn", onClick: function () { copyText(RELAY_SNIPPET); }, children: "复制配置" }) }, "c")],
					[
						fold("怎么启用", [
							"启用后手机用 4G/5G 或任何 Wi-Fi 都能连到这台电脑。需要先部署中继服务（见仓库 relay/README.md），把下面的配置合并进 cordis.patch.yml 里 mobile-remote 的 config 后重启 DSH。",
							E("pre", { className: "dshmr-pre", children: RELAY_SNIPPET }, "s"),
						], "how"),
						fold("说明", REMOTE_HELP, "help"),
					],
					"remote"
				);
			}

			var countdown = formatCountdown(pairing ? pairing.expiresAt - now : 0);
			var relayRows = (data.relays || []).map(function (l) {
				var chip = relayChip(l);
				var name = relayNodeName(l.url);
				return E(
					"div",
					{
						className: "dshmr-row",
						children: [
							E("span", { className: "dshmr-node", title: l.url, children: name || relayHost(l.url) }, "node"),
							E("span", { className: "dshmr-chip " + chip.tone, title: relayLinkLabel(l), children: chip.text }, "chip"),
						],
					},
					"r:" + l.url
				);
			});
			// 地址、完整状态与错误原因收进「节点详情」
			var nodeDetails = (data.relays || []).map(function (l) {
				var name = relayNodeName(l.url);
				return E("div", { className: "dshmr-kv", children: [
					E("span", { children: (name ? name + " · " : "") + l.url }, "u"),
					E("span", { children: relayLinkLabel(l) }, "s"),
				] }, "nd:" + l.url);
			});
			var pairBody =
				pairing && countdown
					? E(
							"div",
							{
								className: "dshmr-qr",
								children: [
									E("img", { src: pairing.qr, alt: "配对二维码" }, "img"),
									// 本机公钥指纹：手机配对时会显示同一串数字，用户在这里逐段核对。
									pairing.fingerprint ? fpLine(pairing.fingerprint) : null,
									E("div", { className: "dshmr-actions", children: [
										timeChip(countdown, "一次性配对码的剩余有效期"),
										E("button", { className: "dshmr-btn", onClick: function () { copyText(pairing.uri); }, children: "复制配对链接" }, "cp"),
										E("button", { className: "dshmr-btn", onClick: function () { setPairing(null); }, children: "关闭" }, "x"),
									] }, "b"),
								],
							},
							"pair"
						)
					: E("div", { className: "dshmr-center", children: E("button", { className: "dshmr-btn dshmr-primary", disabled: busy, onClick: createPairing, children: pairing ? "二维码已过期，重新生成" : "生成配对二维码" }, "gen") }, "pair");
			return [
				card("dshmr-remote", REMOTE_TITLE, null, [E("div", { className: "dshmr-rows", children: relayRows }, "relays"), pairBody], [nodeDetails.length ? fold("节点详情", nodeDetails, "nodes") : null, fold("说明", REMOTE_HELP, "help")].filter(Boolean), "remote"),
				devicesCard(devices),
			];
		}
		exports.RelayPanel = RelayPanel;

		/**
		 * 默认二维码（T-71，D-01 / C-15）：局域网加密配对。
		 *
		 * 以前这一页的第一个二维码是 `DSHREMOTE|地址|口令`：手机之后的每个请求都在局域网上明文带着访问口令，
		 * 同一个 Wi-Fi 里谁都能截获。现在第一个二维码是 `dsh://pair?…&lan=…`（允许中继时同时带中继地址，出门后用来建立直连）：手机在 LAN 桥上
		 * 走 Noise 加密握手配对，口令从头到尾不出现在网络上；不需要中继、不需要账号、不收费（D5）。
		 * 配对码一次性、5 分钟有效：页面开着时到期自动换新，配对成功也换新（下一台手机用新码）。
		 * LAN 桥没开（web 版）或插件太旧时拿不到 → onAvailability(false)，页面退回旧二维码并说明它不加密。
		 *
		 * 返回「局域网配对」卡片的正文（二维码、本机指纹、复制链接）；倒计时通过 onCountdown 交给卡片标题行。
		 */
		function LanPairing(props) {
			var onAvailability = props && typeof props.onAvailability === "function" ? props.onAvailability : function () {};
			var stHook = useState({ status: "loading" });
			var st = stHook[0];
			var setSt = stHook[1];
			var genHook = useState(0);
			var gen = genHook[0];
			var setGen = genHook[1];
			var nowHook = useState(Date.now());
			var now = nowHook[0];
			var setNow = nowHook[1];

			useEffect(
				function () {
					var alive = true;
					// 先记下已经在名单里的手机：之后多出来的那台 = 刚用这个码配对的
					relayCall("/status", "GET")
						.then(
							function (s) {
								return ((s && s.devices) || []).map(function (d) {
									return d.id;
								});
							},
							function () {
								return [];
							}
						)
						.then(function (known) {
							return relayCall("/pairing", "POST", { mode: "lan" }).then(function (res) {
								if (!alive) return;
								setNow(Date.now());
								setSt({ status: "ready", uri: res.uri, qr: res.qr, fingerprint: res.fingerprint, expiresAt: res.expiresAt, knownIds: known });
								onAvailability(true);
							});
						})
						.catch(function (err) {
							if (!alive) return;
							setSt({ status: "unavailable", code: err && err.code, message: String((err && err.message) || err) });
							onAvailability(false);
						});
					return function () {
						alive = false;
					};
				},
				[gen]
			);
			useEffect(
				function () {
					if (st.status !== "ready") return undefined;
					var ticks = 0;
					var h = setInterval(function () {
						var t = Date.now();
						setNow(t);
						if (st.expiresAt - t <= 0) {
							setGen(function (g) {
								return g + 1;
							});
							return;
						}
						ticks += 1;
						if (ticks % 4 !== 0) return;
						relayCall("/status", "GET").then(
							function (s) {
								var fresh = ((s && s.devices) || []).filter(function (d) {
									return st.knownIds.indexOf(d.id) < 0;
								});
								if (fresh.length === 0) return;
								toast("已配对：" + fresh[0].name);
								setGen(function (g) {
									return g + 1;
								});
							},
							function () {}
						);
					}, 1000);
					return function () {
						clearInterval(h);
					};
				},
				[st]
			);

			if (st.status === "loading") return E("div", { className: "dshmr-empty", children: "加载中…" });
			if (st.status !== "ready") return null;
			var countdown = formatCountdown(st.expiresAt - now) || "0:00";
			return E("div", {
				className: "dshmr-qr",
				children: [
					E("img", { src: st.qr, alt: "加密配对二维码" }, "img"),
					fpLine(st.fingerprint),
					E("div", { className: "dshmr-actions", children: [
						timeChip(countdown, "一次性配对码的剩余有效期，到期自动换新"),
						E("button", { className: "dshmr-btn", onClick: function () { copyText(st.uri); }, children: "复制配对链接" }, "cp"),
					] }, "act"),
				],
			});
		}
		exports.LanPairing = LanPairing;

		/**
		 * 设置页 section：连接移动端设备。三张卡片：
		 * 1. 局域网配对（LanPairing，默认、加密、免费）。旧版 App（1.1 及更早）读不了它：它们用的
		 *    `DSHREMOTE|地址|口令` 二维码收在「旧版 App」后面，并写明不加密。插件拿不到加密配对时（LAN 桥没开），
		 *    这张卡片直接显示旧二维码，同样写明不加密。
		 * 2. 远程配对、3. 已连接设备（RelayPanel）。
		 */
		function MobileDeviceSection() {
			var state = useState({ status: "loading", urls: [], token: "" });
			var data = state[0];
			var setData = state[1];
			// T-62：撤销设备会更换口令；递增它就重新读取 qr-config（新口令、新二维码）。
			var reloadHook = useState(0);
			var reloadKey = reloadHook[0];
			var setReloadKey = reloadHook[1];
			// null = 还不知道；true = 有局域网加密配对；false = 没有（只能用旧二维码）
			var lanHook = useState(null);
			var lan = lanHook[0];
			var setLan = lanHook[1];
			var legacyHook = useState(false);
			var legacyOpen = legacyHook[0];
			var setLegacyOpen = legacyHook[1];

			useEffect(function () {
				var alive = true;
				fetch(QR_CONFIG, { headers: { accept: "application/json" } })
					.then(function (res) {
						if (!res.ok) throw new Error("HTTP " + res.status);
						return res.json();
					})
					.then(function (body) {
						if (!alive) return;
						var urls = Array.isArray(body.urls) ? body.urls : [];
						// v3.0.0 review：path 从 qr-config 读取（不再硬编码 /m——插件挂载路径可配置）
						setData({ status: "ready", urls: urls, token: String(body.token ?? ""), basePath: String(body.path || "/m") });
					})
					.catch(function (err) {
						if (!alive) return;
						setData({
							status: "error",
							urls: [],
							token: "",
							message: String(err?.message ?? err),
						});
					});
				return function () {
					alive = false;
				};
			}, [reloadKey]);

			/**
			 * 旧二维码（不加密）+ 连接信息。返回 { body, notes }：body 是表面（二维码、地址、口令与复制按钮），
			 * notes 是收进折叠里的警告与说明（不加密的原因、口令为空、别截屏转发）。
			 */
			function legacyBlock() {
				if (data.status === "loading") return { body: [E("div", { className: "dshmr-empty", children: "加载中…" }, "lg-l")], notes: [] };
				if (data.status === "error") {
					return {
						body: [E("div", { className: "dshmr-empty", children: "无法获取连接信息" }, "lg-e")],
						notes: [E("div", { className: "dshmr-box dshmr-box-err", children: "无法获取连接信息：" + data.message + "（确认手机连接插件已启用，且路径为 /m）" }, "lg-e")],
					};
				}
				// v3.0.0 review：二维码 URL 携带挂载路径（App 端解析后使用，不再写死 /m）
				// PR #32：路径拼接的坑与取舍见上方 buildQrPayload 注释
				var mount = String(data.basePath || "/m").replace(/\/+$/, "");
				var qrPayload = buildQrPayload(data);
				var qrSrc = mount + "/qr.png?text=" + encodeURIComponent(qrPayload);
				var body = [
					E("div", { className: "dshmr-qr", children: [E("img", { src: qrSrc, alt: "连接二维码（不加密）" }, "img")] }, "lg-qr"),
					E("div", {
						className: "dshmr-rows",
						children: data.urls
							.map(function (u) {
								return E("div", { className: "dshmr-row", children: [
									E("span", { className: "dshmr-url", children: u }, "u"),
									E("button", { className: "dshmr-btn", style: { marginLeft: "auto" }, onClick: function () { copyText(u); }, children: "复制" }, "c"),
								] }, u);
							})
							.concat([
								E("div", { className: "dshmr-row", children: [
									E("span", { children: "访问口令" }, "l"),
									E("span", { className: "dshmr-url", children: data.token ? data.token.slice(0, 6) + "…" + data.token.slice(-4) : "未启用" }, "v"),
									data.token ? E("button", { className: "dshmr-btn", style: { marginLeft: "auto" }, onClick: function () { copyToken(data.token); }, children: "复制" }, "c") : null,
								] }, "lg-token"),
							]),
					}, "lg-rows"),
				];
				var notes = [
					E("div", { className: "dshmr-box dshmr-box-warn", children:
						"⚠️ 这个二维码不加密：用它连接后，手机的每个请求都会在局域网上明文带着访问口令，同一个 Wi-Fi 里的人可以截获并控制这台电脑上的 agent。只给还不能更新的旧版 App（1.1 及更早）用；更新 App 后请改扫" +
						(lan ? "加密的局域网配对二维码。" : "加密二维码（需要打开 LAN 桥）。") }, "lg-warn"),
					data.token
						? null
						: E("div", { className: "dshmr-box dshmr-box-err", children:
								"⚠️ 访问口令为空（局域网/内网环境）：现在只有这台电脑能连接，手机连不上。要让手机连接，请删掉 cordis.patch.yml 里空的 authToken（默认的 \"@auto\" 会自动生成口令），或打开 lanBridge / 中继，然后重启。" }, "lg-empty"),
					"旧版 App → 扫码连接 → 对准这个二维码；也可以在 App 里手动填写上面的地址和访问口令。",
					"二维码包含访问口令，仅在本机显示；请勿截屏转发。App 与手机浏览器（/m 网页）共用同一连接。",
				];
				return { body: body, notes: notes };
			}

			var lanBody = [E(LanPairing, { onAvailability: setLan }, "lan")];
			var lanFolds = [];
			var lanChip = [];
			if (lan === false) {
				var lg = legacyBlock();
				lanChip = [E("span", { className: "dshmr-chip dshmr-bad", children: "不加密" }, "chip")];
				lanBody = lanBody.concat(lg.body);
				lanFolds = [fold("为什么是旧二维码", ["这台电脑上局域网加密通道不可用（LAN 桥没有在监听，例如 DSH 网页版），所以这里显示的是不加密的旧二维码。"].concat(lg.notes), "why")];
			} else if (lan === true) {
				lanFolds = [
					E("button", { className: "dshmr-fold-btn", "aria-expanded": legacyOpen ? "true" : "false", onClick: function () { setLegacyOpen(!legacyOpen); }, children: "旧版 App（1.1 及更早）" }, "lg-toggle"),
					fold("说明", LAN_HELP, "help"),
				];
			}
			var cards = [card("dshmr-lan" + (lan === false ? " dshmr-wide" : ""), "局域网配对", lanChip, lanBody, lanFolds, "lan-card")];
			if (lan === true && legacyOpen) {
				var lg2 = legacyBlock();
				cards.push(
					card(
						"dshmr-legacy",
						"旧版 App 二维码",
						[
							E("span", { className: "dshmr-chip dshmr-bad", children: "不加密" }, "chip"),
							E("button", { className: "dshmr-btn", style: { marginLeft: "8px" }, onClick: function () { setLegacyOpen(false); }, children: "收起" }, "x"),
						],
						lg2.body,
						[fold("为什么不加密", lg2.notes, "why")],
						"legacy-card"
					)
				);
			}
			cards.push(E(RelayPanel, { onCredentialsChanged: function () { setReloadKey(function (k) { return k + 1; }); } }, "relay"));
			return E("div", {
				className: "dshmr",
				children: [E("style", { children: CSS }, "css"), E("div", { className: "dshmr-grid", children: cards }, "grid")],
			});
		}

		/** 注册设置页 section（id: mobile-device）。 */
		function apply(ctx) {
			ctx.slots.inject("settings.section", function () {
				return ctx.slots.register(
					{
						name: "settings.section",
						id: "mobile-device",
						order: 90,
						label: "连接移动端设备",
					},
					MobileDeviceSection
				);
			});
		}
		exports.apply = apply;

		return module.exports;
	},
});
