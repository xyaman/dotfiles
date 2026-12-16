import type { Cleanup, Frozen, PluginContext } from "yuke:plugins";
import type { Block, SessionSettings, StoredEvent } from "yuke:protocol";

/** The most characters of the user messages in the notice: about 6K tokens, newest first. */
const MESSAGES_CHARS = 24_000;

/** The most characters of one user message. A longer one is cut, and the notice names its seq. */
const MESSAGE_CHARS = 4_000;

/** The most characters of the last answer. */
const ANSWER_CHARS = 6_000;

/** The start and the end of the notice that the model reads. */
const NOTICE_START = '<system_notification plugin="handoff">';
const NOTICE_END = "</system_notification>";

/** A message of the user in the old session. */
interface Message {
  seq: number;
  text: string;
}

/** What the notice tells about the old session. */
interface Digest {
  messages: Message[];
  answer: string;
  end: string;
  previous: string | undefined;
}

/**
 * The text of `blocks`, with a marker for each attachment.
 * @param {readonly Frozen<Block>[]} blocks
 * @returns {string}
 */
function textOf(blocks: readonly Frozen<Block>[]): string {
  return blocks
    .map((block) => (block.kind === "userText" || block.kind === "assistantText" ? block.text : block.kind === "media" ? "[attachment]" : ""))
    .filter((text) => text !== "")
    .join("\n");
}

/**
 * `text` cut to `max` characters, keeping its start and its end.
 * @param {string} text
 * @param {number} max
 * @param {string} marker
 * @returns {string}
 */
function cut(text: string, max: number, marker: string): string {
  if (text.length <= max) return text;
  const half = Math.floor(max / 2);
  return `${text.slice(0, half)}\n[${marker}]\n${text.slice(-half)}`;
}

/**
 * The user messages, the last answer, and the end of the session in `events`.
 * @param {readonly Frozen<StoredEvent>[]} events
 * @returns {Digest}
 */
function digestOf(events: readonly Frozen<StoredEvent>[]): Digest {
  const messages: Message[] = [];
  let answer: string[] = [];
  let end = "it has no finished turn";
  let previous: string | undefined;

  for (const event of events) {
    if (event.kind !== "commit") continue;

    // The commit starts with the model blocks of its inputs, in input order.
    let at = 0;
    for (const input of event.consumed) {
      const blocks = event.commit.blocks.slice(at, at + input.blockCount);
      at += input.blockCount;

      // A notice of an earlier handoff names the session before the old one.
      const model = textOf(blocks);
      if (model.startsWith(NOTICE_START)) previous = /^Its full record: (.+)$/m.exec(model)?.[1];

      if (input.source.kind !== "user" || input.kind !== "message") continue;
      const text = textOf(input.displayContent ?? blocks).trim();
      if (text === "") continue;
      messages.push({ seq: event.seq, text });
      answer = [];
    }

    for (const block of event.commit.blocks.slice(at)) {
      if (block.kind === "assistantText" && block.text.trim() !== "") answer.push(block.text.trim());
    }

    const ended = event.commit.end;
    if (ended?.kind === "completed") end = "its last turn completed";
    if (ended?.kind === "stopped") end = "its last turn was stopped";
    if (ended?.kind === "cancelled") end = "the user cancelled its last turn before it ended";
    if (ended?.kind === "failed") end = `its last turn failed: ${ended.error}`;
  }

  return { messages, answer: answer.join("\n\n"), end, previous };
}

/**
 * The body of the notice that the model reads: the user messages of the old session, its answers since the last one,
 * and how to read more.
 * @param {string} path
 * @param {string} folder
 * @param {Digest} digest
 * @param {boolean} empty
 * @returns {string}
 */
function noticeOf(path: string, folder: string, digest: Digest, empty: boolean): string {
  // The newest messages fill the budget first.
  const kept: string[] = [];
  let left = MESSAGES_CHARS;
  let skipped = 0;
  for (const message of digest.messages.toReversed()) {
    const text = `[seq ${message.seq}] ${cut(message.text, MESSAGE_CHARS, `cut, the full text is at seq ${message.seq}`)}`;
    if (text.length > left) {
      skipped = digest.messages.length - kept.length;
      break;
    }
    kept.unshift(text);
    left -= text.length;
  }

  const lines = [
    "The user moved the work of an earlier session into this new session, to start with a small context.",
    `Its full record: ${path}`,
    `Its folder: ${folder}`,
    `State: ${digest.end}.`,
  ];
  if (digest.previous !== undefined) lines.push(`That session continued an earlier one: ${digest.previous}`);

  lines.push("", "## The messages of the user in that session, oldest first");
  if (skipped > 0) lines.push(`[${skipped} older messages are left out; read them in the record]`);
  lines.push(...(kept.length > 0 ? kept : ["(none)"]));

  const answer = digest.answer.length > ANSWER_CHARS ? `[earlier text cut]\n${digest.answer.slice(-ANSWER_CHARS)}` : digest.answer;
  lines.push("", "## Its answers since the last message of the user", answer === "" ? "(none)" : answer);

  lines.push(
    "",
    "## More details",
    "Each line of the record is one event with a seq. A commit event holds .commit.blocks: userText and assistantText {text}, toolCall {callId, name, arguments}, toolResult {callId, content, isError}. Its .consumed lists the inputs, and .source.kind tells a user from a plugin.",
    `- One event: jq -c 'select(.seq==N)' ${path}`,
    `- Tool calls: jq -r 'select(.kind=="commit") | .seq as $s | .commit.blocks[] | select(.kind=="toolCall") | "[\\($s)] \\(.name) \\(.arguments | .[0:200])"' ${path}`,
    `- A search: jq -r 'select(.kind=="commit") | .seq as $s | .commit.blocks[] | tostring | select(test("WORD"; "i")) | "[\\($s)] \\(.[0:300])"' ${path}`,
    `- Every answer: jq -r 'select(.kind=="commit") | .seq as $s | .commit.blocks[] | select(.kind=="assistantText") | "[\\($s)] \\(.text)"' ${path}`,
    "Read details only when the task needs them. The files can differ from the record, so check their state, such as with git status, before you change them.",
    "",
    empty
      ? "The user sent no message. If the last task of the user is still in progress, continue it. If it is done, or the last turn was cancelled or failed, say in a few lines where the work stands, and wait."
      : "The message of the user after this notice is the next task.",
  );
  // A message can hold the closing tag, and that tag would end the notice early.
  return lines.join("\n").replaceAll(NOTICE_END, "</ system_notification>");
}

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
    const digest = digestOf(events);
    const title = (await sessions.get(oldId)).title ?? digest.messages[0]?.text.slice(0, 60) ?? "the last session";

    // Hold the new session so it stays open until the chat shows it.
    const newId = await sessions.create(settings);
    using handle = await sessions.open(newId, { tail: 0, onEvent: () => {} });

    // Show asks before it stops the jobs of the old session, then closes it.
    await chat.show(newId);
    if (chat.sessionId() !== newId) return;

    // The session folder name is the id without dashes.
    const path = `${sessionsDir}/${oldId.replaceAll("-", "")}/events.jsonl`;
    const text = message.trim();

    // Both inputs go out together, so one turn takes the notice and the message.
    const notice = handle.notifyModel({ display: `Continued from "${title}"`, text: noticeOf(path, settings.folder, digest, text === "") });
    if (text !== "") await handle.sendMessage({ content: [{ kind: "userText", text }] });
    await notice;
  }

  tui.commands.add({
    name: "handoff",
    description: "Continue this session in a new one with a small context",
    slash: "handoff",
    aliases: ["carry"],
    argumentHint: "[message]",
    run: (args) => handoff(typeof args === "string" ? args : "").catch((error: unknown) => ctx.notify("error", `Handoff failed: ${String(error)}`)),
  });

  return undefined;
}
