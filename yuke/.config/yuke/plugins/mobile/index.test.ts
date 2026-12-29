import { ChatDocument, type ChatService } from "yuke:chat";
import { writeTextFile } from "yuke:fs";
import type { PluginContext } from "yuke:plugins";
import {
  assert,
  assertEquals,
  createFrame,
  createHost,
  type FrameTest,
  folder,
  type PluginUnderTest,
  reply,
  type Reply,
  type TestSession,
  test,
} from "yuke:test";
import { measure, type Tui } from "yuke:tui";

const replies = [
  reply.toolCalls(
    [
      { name: "read", args: { path: "a.txt" } },
      { name: "exec", args: { command: "printf '1\\n2\\n3\\n'" } },
    ],
    { text: "Let me look." },
  ),
  reply.toolCalls([{ name: "edit", args: { path: "a.txt", old_string: "hello", new_string: "bye" } }]),
  reply.text("Done. I changed **a.txt**."),
];

/**
 * Runs one turn with three tool calls in a chat of `frame`.
 * @param {FrameTest} frame The terminal.
 * @param {Record<string, unknown>} options The options of the plugin.
 * @param {readonly Reply[]} responses The scripted model replies.
 * @returns {Promise<{ tui: Tui; chat: ChatService; session: TestSession; close: () => Promise<void> }>} The surfaces of a helper plugin, and the close of the host.
 */
async function turn(frame: FrameTest, options: Record<string, unknown>, responses: readonly Reply[] = replies) {
  let helper: PluginContext | undefined;
  const plugins: PluginUnderTest[] = [
    { bundled: "chat" },
    {
      name: "helper",
      uses: ["chat"],
      apply: (ctx: PluginContext) => {
        helper = ctx;
      },
    },
    { folder: import.meta.dirname ?? ".", options },
  ];
  const host = await createHost({ frame, plugins, replies: responses });
  await writeTextFile(`${folder()}/a.txt`, "hello\nworld\n");
  frame.start();
  const session = await host.openSession();
  assert(helper !== undefined);
  await helper.get("chat")?.show(session.id);
  await session.sendMessage("please fix a.txt");
  const tui = helper.get("tui");
  const chat = helper.get("chat");
  assert(tui !== undefined && chat !== undefined);
  return { tui, chat, session, close: () => host.close() };
}

test("a phone shows one summary row for each run of tools", async () => {
  using frame = createFrame({ width: 44, height: 20 });
  const run = await turn(frame, { mode: "on" });
  const text = frame.text();
  assert(text.includes("│ read × 1 · exec × 1 · edit × 1 +1 −1"), text);
  assert(!text.includes("[exit code"), text);
  assert(!text.includes("-hello"), text);
  assert(text.includes("Done. I changed a.txt."), text);
  await run.close();
});

test("a tap does not open a group", async () => {
  using frame = createFrame({ width: 44, height: 20 });
  const run = await turn(frame, { mode: "on" });
  const before = frame.rows();
  const at = frame.at("│ read × 1");
  frame.click(at.column, at.row);
  frame.key("ctrl+o");
  assertEquals(frame.rows(), before);
  await run.close();
});

test("a wide chat looks as the bundled chat", async () => {
  using frame = createFrame({ width: 100, height: 30 });
  const run = await turn(frame, { mode: "auto" });
  const rows = frame.rows();
  assert(rows.join("\n").includes("[exit code: 0]"), rows.join("\n"));
  run.chat.setPresentation((options) => new ChatDocument(options.id, options.folds, options.images));
  assertEquals(frame.rows(), rows);
  await run.close();
});

test("off keeps the bundled look on a narrow chat", async () => {
  using frame = createFrame({ width: 44, height: 30 });
  const run = await turn(frame, { mode: "off" });
  assert(frame.text().includes("[exit code: 0]"), frame.text());
  await run.close();
});

test("the same session restores the full desktop transcript and draft", async () => {
  using frame = createFrame({ width: 100, height: 40 });
  const run = await turn(frame, { mode: "off" });
  const sessionId = run.chat.sessionId();
  const transcript = JSON.stringify(run.session.transcript.entries);
  frame.paste("a dictated draft");
  const before = frame.rows();
  assert(before.join("\n").includes("[exit code: 0]"));

  run.tui.commands.run("mobile:toggle", "on");
  frame.resize({ width: 44, height: 20 });
  assert(!frame.text().includes("[exit code"), frame.text());
  assert(frame.text().includes("│ read × 1"), frame.text());
  assert(frame.text().includes("a dictated draft"), frame.text());
  const at = frame.at("│ read × 1");
  frame.click(at.column, at.row);
  frame.key("ctrl+o");

  run.tui.commands.run("mobile:toggle", "auto");
  frame.resize({ width: 100, height: 40 });
  assertEquals(frame.rows(), before);
  assertEquals(run.chat.sessionId(), sessionId);
  assertEquals(JSON.stringify(run.session.transcript.entries), transcript);
  await run.close();
});

test("mobile tool summaries have a colored gutter and text distinct from prose", async () => {
  using frame = createFrame({ width: 44, height: 20 });
  const run = await turn(frame, { mode: "on" });
  const gutter = frame.at("│ read × 1");
  const tool = frame.at("read × 1");
  const prose = frame.at("Done. I changed");
  const gutterStyle = frame.frame.cells[gutter.row]?.[gutter.column]?.style;
  const proseStyle = frame.frame.cells[prose.row]?.[prose.column]?.style;
  assert(gutterStyle !== undefined && proseStyle !== undefined);
  assertEquals(gutterStyle.bold, true);
  assert(JSON.stringify(gutterStyle.fg) !== JSON.stringify(proseStyle.fg));

  for (let offset = 0; offset < "read × 1 · exec × 1 · edit × 1".length; offset += 1) {
    const cell = frame.frame.cells[tool.row]?.[tool.column + offset];
    assert(cell !== undefined);
    assertEquals(cell.style.fg, gutterStyle.fg);
  }
  await run.close();
});

test("mobile summaries wrap with colored gutters and preserve their tail", async () => {
  using frame = createFrame({ width: 20, height: 30 });
  const run = await turn(frame, { mode: "on" });
  const before = frame.rows();
  const summary = before.filter((line) => line.includes("│ "));
  assert(summary.length > 1, before.join("\n"));
  assertEquals(
    summary.map((line) => line.slice(line.indexOf("│ ") + 2)).join(" "),
    "read × 1 · exec × 1 · edit × 1 +1 −1",
  );
  assert(!summary.join("").includes("…"));
  for (const line of summary) assert(measure(line) <= 20, line);
  const first = frame.at("│ ");
  const color = frame.frame.cells[first.row]?.[first.column]?.style.fg;
  for (let row = 0; row < before.length; row += 1) {
    const column = before[row]?.indexOf("│ ") ?? -1;
    if (column < 0) continue;
    const style = frame.frame.cells[row]?.[column]?.style;
    assertEquals(style?.fg, color);
    assertEquals(style?.bold, true);
  }
  const removed = frame.at("−1");
  assert(JSON.stringify(frame.frame.cells[removed.row]?.[removed.column]?.style.fg) !== JSON.stringify(color));

  frame.resize({ width: 44, height: 30 });
  assert(frame.text().includes("│ read × 1 · exec × 1 · edit × 1 +1 −1"), frame.text());
  frame.resize({ width: 20, height: 30 });
  assertEquals(frame.rows(), before);
  await run.close();
});

for (const example of [
  { name: "read", args: { path: "a.txt" }, expected: "│ read × 1", hidden: "Read a.txt" },
  { name: "exec", args: { command: "printf 'command result'" }, expected: "│ exec × 1", hidden: "command result" },
  {
    name: "edit",
    args: { path: "a.txt", old_string: "hello", new_string: "bye" },
    expected: "│ edit × 1 +1 −1",
    hidden: "Edit a.txt",
  },
]) {
  test(`a single ${example.name} uses the count summary, not the full title`, async () => {
    using frame = createFrame({ width: 44, height: 20 });
    const run = await turn(frame, { mode: "on" }, [
      reply.toolCalls([{ name: example.name, args: example.args }]),
      reply.text("Done."),
    ]);
    const text = frame.text();
    assert(text.includes(example.expected), text);
    assert(!text.includes(example.hidden), text);
    assert(!text.includes("[exit code"), text);
    const at = frame.at(example.expected);
    const before = frame.rows();
    frame.click(at.column, at.row);
    frame.key("ctrl+o");
    assertEquals(frame.rows(), before);
    await run.close();
  });
}
