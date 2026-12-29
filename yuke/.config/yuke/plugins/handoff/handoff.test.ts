import type { ChatService } from "yuke:chat";
import type { Frame } from "yuke:test";
import type { Tui } from "yuke:tui";
import { assert, assertEquals, createFrame, createHost, folder, reply, test, waitForSettled } from "yuke:test";

const pluginFolder = import.meta.dirname!;

/**
 * The text of each row of `frame`, one row per line.
 * @param {Frame} frame
 * @returns {string}
 */
function screen(frame: Frame): string {
  return frame.cells.map((row) => row.map((cell) => cell.text).join("")).join("\n");
}

/**
 * Open a session with one finished task, show it, and run the handoff with `message`.
 * @param {string} message
 */
async function handoff(message: string) {
  const frame = createFrame({ width: 100, height: 30 });
  let chat: ChatService | undefined;
  let tui: Tui | undefined;

  const host = await createHost({
    frame,
    plugins: [
      { bundled: "chat" },
      { folder: pluginFolder, dataDir: `${folder()}/data/plugins/handoff` },
      {
        name: "probe",
        tui: {
          uses: ["chat"],
          apply: (ctx) => {
            chat = ctx.get("chat");
            tui = ctx.tui;
            return undefined;
          },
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

  tui.commands.run("handoff:handoff", message);
  await waitForSettled();

  const newId = chat.sessionId();
  assert(newId !== undefined && newId !== old.id, "the chat shows a new session");
  const path = `${folder()}/data/sessions/${old.id.replaceAll("-", "")}/events.jsonl`;
  const text = host.requests.at(-1)?.messages.at(-1)?.text ?? "";
  return { frame, host, path, text };
}

test("the user sees the message, and the model reads the old session first", async () => {
  const run = await handoff("now do step two");
  using _frame = run.frame;
  await using _host = run.host;

  assert(run.text.startsWith('<system_notification plugin="handoff">The user moved the work'), run.text);
  assert(run.text.includes(`Its full record: ${run.path}\nIts folder: `), run.text);
  assert(run.text.includes("\nState: its last turn completed."), run.text);
  assert(/\[seq \d+\] Build step one\n/.test(run.text), run.text);
  assert(run.text.includes("## Its answers since the last message of the user\nDone with step one."), run.text);
  assert(run.text.includes(`jq -c 'select(.seq==N)' ${run.path}`), run.text);
  assert(run.text.includes("The message of the user after this notice is the next task.</system_notification>\n"), run.text);
  assert(run.text.endsWith("now do step two"), run.text);

  const shown = screen(run.frame.draw());
  assert(shown.includes("now do step two"), shown);
  assert(shown.includes("Notification · handoff"), shown);
  assert(!shown.includes("Its full record"), shown);
  assertEquals(run.host.requests.length, 3);
});

test("without a message, the user sees one notice line", async () => {
  const run = await handoff("");
  using _frame = run.frame;
  await using _host = run.host;

  assert(run.text.includes("The user sent no message. If the last task"), run.text);
  const shown = screen(run.frame.draw());
  assert(shown.includes('Continued from "Build step one"'), shown);
  assert(!shown.includes("Its full record"), shown);
});
