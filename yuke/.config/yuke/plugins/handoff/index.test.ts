import type { ChatService } from "yuke:chat";
import type { Tui } from "yuke:tui";
import { assert, assertEquals, createFrame, createHost, folder, reply, test, waitForSettled } from "yuke:test";

const pluginFolder = import.meta.dirname!;

test("handoff starts a new session that points to the old one", async () => {
  using frame = createFrame({ width: 100, height: 30 });
  let chat: ChatService | undefined;
  let tui: Tui | undefined;
  const dataDir = `${folder()}/data/plugins/handoff`;

  await using host = await createHost({
    frame,
    plugins: [
      { bundled: "chat" },
      { folder: pluginFolder, dataDir },
      {
        name: "probe",
        uses: ["chat"],
        apply: (ctx) => {
          chat = ctx.get("chat");
          tui = ctx.get("tui");
          return undefined;
        },
      },
    ],
    replies: [
      reply.toolCalls([{ name: "read", args: { path: "a.ts" } }]),
      reply.text("Done with step one."),
      reply.text("Continuing."),
    ],
  });
  frame.start();

  const old = await host.openSession();
  await old.sendMessage("Build step one");
  assert(chat && tui);
  await chat.show(old.id);
  await waitForSettled();

  tui.commands.run("handoff:handoff", "now do step two");
  await waitForSettled();

  const newId = chat.sessionId();
  assert(newId !== undefined && newId !== old.id, "the chat shows a new session");

  const text = host.requests.at(-1)?.messages.at(-1)?.text ?? "";
  const path = `${folder()}/data/sessions/${old.id.replaceAll("-", "")}/events.jsonl`;
  assert(text.startsWith(`Continue the work of the session in ${path}\n`), text);
  assert(text.includes(`"[\\($s) \\(.kind)] \\(.text)"' ${path}`), text);
  assert(text.endsWith("filter by seq for details.\n\nnow do step two"), text);
  assertEquals(host.requests.length, 3);
});
