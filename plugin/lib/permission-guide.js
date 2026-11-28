/**
 * 权限配置引导（P1-20）。
 *
 * 用户 2026-11-16 的原话：「像 iOS 这种权限要求比较高的，我们要做好用户权限配置引导，
 * 方便用户找到对应的地方来配置权限。」他要的不是「弹一次系统授权框」——
 * 系统框只会弹**一次**，用户点掉之后就再也没有入口了，而 App 从此有功能静默失效：
 * 通知不响、扫码用不了。这才是那句话真正针对的问题。
 *
 * 所以这里只做两件事，都不碰平台 API（那部分留在 `local_notifications.dart` 与
 * 新增的跳转封装里），这样规则本身可测：
 *   1. `PERMISSION_GUIDE`：每项权限的「为什么需要 / 不开会怎样 / 去哪开」三句话；
 *   2. `guideFor()`：根据当前状态决定该不该提示、提示哪一句。
 *
 * 三条写文案的规矩（不做就会变成又一堆没人看的小字）：
 *   - **说清楚失去什么，而不是说权限名字。**「通知」是系统词；「任务跑完你收不到提醒」
 *     才是用户能判断的事。
 *   - **不吓人。** 不用「必须」「否则无法使用」——除了连接本身，其它都能关掉还继续用。
 *   - **一定给出下一步。** 每项要么能直达系统设置，要么明确说清路径。
 */

/**
 * @typedef {object} GuideItem
 * @property {string} key 稳定标识（持久化与测试用）
 * @property {string} title 用户看到的名字
 * @property {string} why 为什么需要（说人话，不说权限名）
 * @property {string} cost 不开会失去什么（具体到用户能感知的结果）
 * @property {string} how 去哪开（iOS / Android 的路径写在一起，用户只看自己那半句）
 * @property {boolean} required 关掉之后 App 是否还能正常用
 */

/** @type {Record<string, GuideItem>} */
export const PERMISSION_GUIDE = {
  notifications: {
    key: "notifications",
    title: "通知",
    why: "任务跑完、需要你回答、或者出错时，用一条通知告诉你，不用一直盯着屏幕。",
    cost: "不开的话：这些事只在 App 打开时才知道，人在外面就等于没消息。",
    how: "iOS：设置 → 通知 → DSH Mobile；Android：设置 → 应用 → DSH Mobile → 通知。",
    required: false,
  },
  camera: {
    key: "camera",
    title: "相机",
    why: "扫描电脑上显示的二维码来配对，比手输地址和口令快得多。",
    cost: "不开的话：仍然可以在「连接」页手动输入地址和口令，只是慢一点。",
    how: "iOS：设置 → DSH Mobile → 相机；Android：设置 → 应用 → DSH Mobile → 权限 → 相机。",
    required: false,
  },
  photos: {
    key: "photos",
    title: "相册",
    why: "把手机里的图片发给电脑上的 agent，它才能看图。",
    cost: "不开的话：只能发文字，图片发不出去。",
    how: "iOS：设置 → DSH Mobile → 照片；Android：设置 → 应用 → DSH Mobile → 权限 → 照片和视频。",
    required: false,
  },
  localNetwork: {
    key: "localNetwork",
    title: "本地网络",
    why: "在同一 Wi-Fi 下直接连电脑，不经过任何服务器，最快也最省钱。",
    cost: "不开的话：只能走公网中继，速度慢一些，而且需要有中继权益。",
    how: "iOS：设置 → DSH Mobile → 本地网络；Android 无需此权限。",
    required: false,
  },
  backgroundRefresh: {
    key: "backgroundRefresh",
    title: "后台刷新",
    why: "你切到别的 App 之后，任务跑完时仍然能收到提醒。",
    cost: "不开的话：切走后要重新打开 App 才看得到进展。",
    how: "iOS：设置 → DSH Mobile → 后台 App 刷新；Android 由「电池优化」控制，见下方按钮。",
    required: false,
  },
  battery: {
    key: "battery",
    title: "电池优化白名单",
    why: "部分安卓机休眠时会强行冻结后台，连上之后几分钟就断。加进白名单能一直保持连接。",
    cost: "不设的话：锁屏后连接可能掉，回来要重连一次。",
    how: "Android：设置 → 电池 → 电池优化 → 找到 DSH Mobile → 选「不优化」。各家路径不同，下面按钮能直接打开。",
    required: false,
  },
};

/** 全部权限项，按界面上该出现的顺序。 */
export const GUIDE_ORDER = [
  "notifications",
  "localNetwork",
  "backgroundRefresh",
  "battery",
  "camera",
  "photos",
];

/**
 * 根据当前授权状态，算出该给用户看什么。
 *
 * 三种情况必须分开，否则会变成一直骚扰：
 *   - `ok`：已授权，什么都不显示。
 *   - `ask`：系统还能弹框——直接申请就好，不需要引导。
 *   - `guide`：系统不再弹框（被拒绝过 / 被限制），**只有**这时候才该显示「去设置」。
 *
 * 「已拒绝就不再弹框」是 iOS 与 Android 的共同行为，也是这个模块存在的根本原因：
 * 不区分 `ask` 与 `guide` 的话，用户点多少次申请都不会再出现弹框，而界面却以为
 * 「已经问过了」——于是功能静默失效，且没有任何补救入口。
 *
 * @param {object} e
 * @param {string} e.key
 * @param {"ok"|"ask"|"guide"|"unknown"} e.status
 * @param {boolean} [e.dismissed] 用户先前明确关掉了这条提示
 * @returns {{show: false} | {show: true, mode: "guide", item: GuideItem}}
 */
export function guideFor({ key, status, dismissed = false }) {
  const item = PERMISSION_GUIDE[key];
  if (!item) return { show: false };
  if (dismissed) return { show: false };
  if (status !== "guide") return { show: false };
  return { show: true, mode: "guide", item };
}

/**
 * 把一批状态压成「当前最该提示的那一条」。
 *
 * 一次只提示一条：同时弹六张卡的结果是用户全部划掉，从此再也不看。
 * 排序按「失去的东西有多严重」——通知第一（任务跑完不知道），
 * 其次本地网络（省钱），再其次电池（保持连接），相机/相册最后（有替代路径）。
 *
 * @param {Array<{key: string, status: string, dismissed?: boolean}>} states
 * @returns {{show: false} | {show: true, mode: "guide", item: GuideItem}}
 */
export function firstGuide(states) {
  const byKey = new Map();
  for (const s of Array.isArray(states) ? states : []) {
    if (s && typeof s.key === "string") byKey.set(s.key, s);
  }
  for (const key of GUIDE_ORDER) {
    const s = byKey.get(key);
    if (!s) continue;
    const g = guideFor({ key, status: s.status, dismissed: s.dismissed });
    if (g.show) return g;
  }
  return { show: false };
}

/**
 * 平台差异：这条权限在该平台上是否真的存在。
 *
 * 反例很具体：Android 没有「本地网络」权限（它靠的是普通局域网 socket），
 * iOS 没有「电池优化白名单」。把 iOS 的条目显示在 Android 上，用户会去设置里
 * 找一个根本不存在的东西——那比不提示更糟。
 *
 * @param {string} key
 * @param {"ios"|"android"|"other"} platform
 */
export function appliesToPlatform(key, platform) {
  if (!PERMISSION_GUIDE[key]) return false;
  if (key === "localNetwork" || key === "backgroundRefresh") return platform === "ios";
  if (key === "battery") return platform === "android";
  return platform === "ios" || platform === "android";
}

/**
 * 该平台上界面上要列出的权限项。
 *
 * @param {"ios"|"android"|"other"} platform
 * @returns {GuideItem[]}
 */
export function itemsForPlatform(platform) {
  return GUIDE_ORDER.filter((k) => appliesToPlatform(k, platform)).map((k) => PERMISSION_GUIDE[k]);
}

/**
 * 这条权限能不能一键跳到系统设置。
 *
 * 只有 Android 的电池优化有官方直达 Intent；其它都得让用户自己按路径点。
 * 撒谎说「点这个就能开」会让用户点完之后更困惑，所以老实说「我们只能带你去设置页」。
 *
 * @param {string} key
 * @param {"ios"|"android"|"other"} platform
 * @returns {"direct" | "app-settings" | "none"}
 */
export function jumpKind(key, platform) {
  if (!appliesToPlatform(key, platform)) return "none";
  if (key === "battery" && platform === "android") return "direct";
  return "app-settings";
}
