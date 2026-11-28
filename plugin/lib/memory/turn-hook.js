/**
 * The memory write path, per session event (T7 + T-50). Moved out of lib/index.js so the plugin's main file does
 * not grow (test/file-size-budget.test.mjs).
 *
 * At `turn/end`:
 *   - the user's last message of the turn → facts (extract.js; rules only, no model call);
 *   - the agent's last non-empty reply of the turn → promises with a due time (promises.js), T-50.
 * Waiting for turn/end matters: a half-sent sentence is not a statement yet. Nothing here may break the
 * conversation: every failure is logged and swallowed.
 */
import { extractMemories, recordMemories } from "./extract.js";
import { extractPromises } from "./promises.js";

/**
 * @param {object} deps
 * @param {() => boolean} deps.enabled memory switched on in the config
 * @param {() => object|null} deps.getStore the store (throws when it cannot be opened)
 * @param {() => string} deps.getMode work | life
 * @param {(blocks: unknown) => string} deps.blocksToText message content → text
 * @param {(msg: object) => void} deps.broadcast tell the apps
 * @param {{info?: Function, warn: Function}} deps.logger
 * @param {(id: string) => string} [deps.shortId]
 * @param {() => Date} [deps.now]
 */
export function createMemoryTurnHook({ enabled, getStore, getMode, blocksToText, broadcast, logger, shortId = (s) => s, now = () => new Date() }) {
  // 本轮用户说的话 / the agent's latest reply, until turn/end. Only the latest of each: the last message of a
  // turn is its conclusion.
  const pendingUser = new Map(); // sessionId -> text
  const pendingReply = new Map(); // sessionId -> text

  const onEvent = (session, event) => {
    const sid = session?.id;
    if (!sid || !event) return;
    if (event.type === "user/message") {
      try {
        pendingUser.set(sid, blocksToText(event.data?.message?.content));
      } catch {
        // 取不到正文就算了，不影响别的功能。
      }
      return;
    }
    if (event.type === "assistant/message") {
      try {
        const text = blocksToText(event.data?.message?.content);
        if (text && text.trim() !== "") pendingReply.set(sid, text);
      } catch {
        /* same */
      }
      return;
    }
    if (event.type !== "turn/end") return;
    const said = pendingUser.get(sid);
    const reply = pendingReply.get(sid);
    pendingUser.delete(sid);
    pendingReply.delete(sid);
    // 记忆默认关闭：没开时这里一次都不该碰库。
    if ((!said && !reply) || !enabled()) return;
    try {
      const store = getStore();
      if (!store) return;
      const mode = getMode();
      const meta = { sessionId: sid, origin: session.header?.title ?? null };
      let written = 0;
      if (said) {
        const candidates = extractMemories({ text: said, mode });
        if (candidates.length > 0) written += recordMemories({ store, candidates, meta });
      }
      if (reply) {
        for (const p of extractPromises(reply, { now: now() })) {
          try {
            const row = store.add({
              scope: mode === "life" ? "life" : "work",
              kind: "promise",
              text: p.text,
              dueAt: p.dueAt,
              source: "conversation",
              sessionId: meta.sessionId,
              origin: meta.origin,
            });
            if (!row?.restated) written += 1;
          } catch {
            // muted, empty after scrubbing: skip this one.
          }
        }
      }
      if (written > 0) {
        logger.info?.(`mobile-remote: 记住了 ${written} 条（会话 ${shortId(sid)}）`);
        broadcast({ type: "memory/changed" });
      }
    } catch (err) {
      // 记忆写不进去绝不能影响对话本身——它是附加能力，不是主链路。
      logger.warn(`mobile-remote: 记忆写入失败：${err?.message ?? err}`);
    }
  };

  return {
    onEvent,
    /** A session went away: drop what it had pending. */
    forget(sid) {
      pendingUser.delete(sid);
      pendingReply.delete(sid);
    },
    /** "Delete all memory" (T-63): nothing pending may be written back after the wipe. */
    clear() {
      pendingUser.clear();
      pendingReply.clear();
    },
  };
}
