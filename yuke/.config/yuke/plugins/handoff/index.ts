import type { Cleanup, PluginContext } from "yuke:plugins";
import type { SessionSettings } from "yuke:protocol";

/** @param {PluginContext} ctx */
export function apply(ctx: PluginContext): Cleanup | undefined {
  const tui = ctx.get("tui");
  if (!tui) return undefined;
  const chat = ctx.get("chat");
  const sessions = ctx.get("sessions");

  // The data folder is <data>/plugins/handoff, so the sessions are in <data>/sessions.
  const sessionsDir = ctx.dataDir.replace(/\/plugins\/[^/]+\/?$/, "/sessions");

  /**
   * Start a new session that continues the shown one, and send the message.
   * @param {string} message
   */
  async function handoff(message: string): Promise<void> {
    const oldId = chat.sessionId();
    if (oldId === undefined) {
      ctx.notify("warn", "No session to hand off.");
      return;
    }

    // The newest settings event holds the model, the reasoning, and the folder.
    const events = await sessions.events(oldId, { limit: 1_000_000 });
    const last = events.filter((event) => event.kind === "settings").at(-1);
    if (last === undefined) {
      ctx.notify("error", `Session ${oldId} has no settings.`);
      return;
    }
    const settings: SessionSettings = { model: last.model, settings: last.settings, folder: last.folder };

    // Hold the new session so it stays open until the chat shows it.
    const newId = await sessions.create(settings);
    using handle = await sessions.open(newId, { tail: 0, onEvent: () => {} });

    // Show asks before it stops the jobs of the old session, then closes it.
    await chat.show(newId);
    if (chat.sessionId() !== newId) return;

    // The session folder name is the id without dashes.
    const path = `${sessionsDir}/${oldId.replaceAll("-", "")}/events.jsonl`;
    const text = [
      `Continue the work of the session in ${path}`,
      "",
      `Its conversation: jq -r 'select(.kind=="commit") | .seq as $s | .commit.blocks[]? | select(.kind=="userText" or .kind=="assistantText") | "[\\($s) \\(.kind)] \\(.text)"' ${path}`,
      "Tool calls and results are blocks of kind toolCall/toolResult (fields name, arguments, content); filter by seq for details.",
      "",
      message.trim(),
    ].join("\n");
    await handle.sendMessage({ content: [{ kind: "userText", text: text.trim() }] });
  }

  tui.commands.add({
    name: "handoff",
    description: "Continue this session in a new one",
    slash: "handoff",
    argumentHint: "[message]",
    run: (args) => handoff(typeof args === "string" ? args : "").catch((error: unknown) => ctx.notify("error", `Handoff failed: ${String(error)}`)),
  });

  return undefined;
}
