import type { Cleanup, PluginContext } from "yuke:plugins";
import type { SessionId, Usage } from "yuke:protocol";

/**
 * The share of the prompt that the provider read from its cache, such as "cache hit 87%".
 * @param {Usage | undefined} usage The token counts of one answer, or `undefined` before the first answer.
 * @returns {string} The text, with "--%" when the counts are unknown.
 */
export function cacheText(usage: Usage | undefined): string {
  if (usage?.input === undefined || usage.cacheRead === undefined || usage.input === 0) return "cache hit --%";
  // Round down, so 100% means that the whole prompt came from the cache.
  return `cache hit ${Math.floor((usage.cacheRead / usage.input) * 100)}%`;
}

/**
 * Show the cache hit of the last answer of the shown session in the status bar.
 * @param {PluginContext} ctx The plugin context.
 * @returns {Cleanup | undefined} The cleanup.
 */
export function apply(ctx: PluginContext): Cleanup | undefined {
  const tui = ctx.get("tui");
  if (!tui) return undefined;
  const chat = ctx.get("chat");
  const usages = new Map<SessionId, Usage>();
  let remove: (() => void) | undefined;

  // The item stays on the bar. Without a known hit, it shows --%.
  const show = () => {
    const id = chat.sessionId();
    const usage = id === undefined ? undefined : usages.get(id);
    remove = tui.status.set("hit", { text: cacheText(usage), side: "right", order: 19 });
  };

  const stopUpdates = ctx.addListener("session.update", (data) => {
    if (data.update.kind !== "commit") return;
    const usage = data.update.commit.answer?.usage;
    if (usage === undefined) return;
    usages.set(data.sessionId, usage);
    if (data.sessionId === chat.sessionId()) show();
  });
  const stopClose = ctx.addListener("session.closed", (data) => {
    usages.delete(data.sessionId);
  });
  const stopChange = chat.addChangeListener(show);
  show();

  return () => {
    stopUpdates();
    stopClose();
    stopChange();
    remove?.();
  };
}
