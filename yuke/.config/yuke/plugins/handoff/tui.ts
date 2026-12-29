import type { TuiContext } from "yuke:plugins";
import type { SessionId } from "yuke:protocol";
import type { HandoffRequest } from "./server.ts";

/**
 * Adds `/handoff`: continue the shown session in a new one.
 * @param {TuiContext} ctx
 */
export function apply(ctx: TuiContext): undefined {
  const chat = ctx.get("chat");
  const sessions = ctx.get("sessions");

  /**
   * Start a new session that continues the shown one, and send the message.
   * @param {string} message
   */
  async function handoff(message: string): Promise<void> {
    const from = chat.sessionId();
    if (from === undefined) {
      ctx.notify("warn", "No session to hand off.");
      return;
    }

    const to = (await ctx.server.request("create", from)) as SessionId;

    // A session that no one holds closes after 30 seconds, and the user can take longer to answer.
    using _held = await sessions.open(to, { tail: 0, onEvent: () => {} });

    // Show asks before it stops the jobs of the old session, then closes it.
    await chat.show(to);
    if (chat.sessionId() !== to) return;

    await ctx.server.request("send", { from, to, message } satisfies HandoffRequest);
  }

  ctx.tui.commands.add({
    name: "handoff",
    description: "Continue this session in a new one with a small context",
    slash: "handoff",
    aliases: ["carry"],
    argumentHint: "[message]",
    run: (args) => handoff(typeof args === "string" ? args : "").catch((error: unknown) => ctx.notify("error", `Handoff failed: ${String(error)}`)),
  });

  return undefined;
}
