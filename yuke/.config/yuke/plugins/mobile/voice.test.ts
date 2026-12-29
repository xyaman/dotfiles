import type { TuiContext } from "yuke:plugins";
import { assert, assertEquals, createFrame, createHost, type FrameTest, reply, type Reply, test } from "yuke:test";
import { wav } from "./voice.ts";

/** Sound at the start, then nothing until SIGINT. */
const sound = ["sh", "-c", "trap 'exit 0' INT; printf 'abcdefgh'; while :; do sleep 0.05; done"];
const silence = ["sh", "-c", "trap 'exit 0' INT; printf '\\0\\0\\0\\0'; while :; do sleep 0.05; done"];

/**
 * Opens a chat with the plugin.
 * @param {FrameTest} frame The terminal.
 * @param {Record<string, unknown>} options The options of the plugin.
 * @param {readonly Reply[]} replies The scripted model replies.
 */
async function open(frame: FrameTest, options: Record<string, unknown>, replies: readonly Reply[] = []) {
  let helper: TuiContext | undefined;
  const host = await createHost({
    frame,
    replies,
    plugins: [
      { bundled: "chat" },
      { name: "helper", tui: { uses: ["chat"], apply: (ctx: TuiContext) => void (helper = ctx) } },
      { folder: import.meta.dirname ?? ".", options: { voiceUrl: "http://voice.test/", ...options } },
    ],
  });
  frame.start();
  const session = await host.openSession();
  await helper?.get("chat")?.show(session.id);
  return { host, session };
}

/**
 * Waits until the screen shows `text`.
 * @param {FrameTest} frame The terminal.
 * @param {string} text The text.
 */
async function shows(frame: FrameTest, text: string): Promise<void> {
  for (let i = 0; i < 100 && !frame.text().includes(text); i += 1) await new Promise((r) => setTimeout(r, 30));
  assert(frame.text().includes(text), `no "${text}" in:\n${frame.text()}`);
}

/**
 * Taps the middle of `text`.
 * @param {FrameTest} frame The terminal.
 * @param {string} text The text.
 */
function tap(frame: FrameTest, text: string): void {
  const at = frame.at(text);
  frame.click(at.column, at.row);
}

test("speak, stop, and send with taps only", async () => {
  using frame = createFrame({ width: 44, height: 24 });
  const original = globalThis.fetch;
  let body = "";
  globalThis.fetch = async (_input, init) => {
    body = new TextDecoder().decode(init?.body as Uint8Array<ArrayBuffer>);
    return Response.json({ text: "Abre una pestaña nueva." });
  };
  try {
    const run = await open(frame, { mode: "on", recorder: sound }, [reply.text("Hello back.")]);
    tap(frame, "SPEAK");
    await shows(frame, "STOP 0:0");
    tap(frame, "STOP");
    await shows(frame, "Abre una pestaña nueva.");
    await shows(frame, "SPEAK");
    assert(body.includes('name="file"; filename="voice.wav"') && body.includes("abcdefgh"), body);

    tap(frame, "SEND");
    await shows(frame, "Hello back.");
    await run.host.close();
  } finally {
    globalThis.fetch = original;
  }
});

test("silence gives a hint and no request", async () => {
  using frame = createFrame({ width: 44, height: 24 });
  const original = globalThis.fetch;
  let requests = 0;
  globalThis.fetch = async () => {
    requests += 1;
    return Response.json({ text: "" });
  };
  try {
    const run = await open(frame, { mode: "on", recorder: silence });
    tap(frame, "SPEAK");
    await shows(frame, "STOP");
    tap(frame, "STOP");
    await shows(frame, "SPEAK");
    assertEquals(requests, 0);
    await run.host.close();
  } finally {
    globalThis.fetch = original;
  }
});

test("the desktop shows no buttons", async () => {
  using frame = createFrame({ width: 120, height: 30 });
  const run = await open(frame, { mode: "auto" });
  assert(!frame.text().includes("SPEAK"), frame.text());
  await run.host.close();
});

test("a WAV file has the sizes of its audio", () => {
  const file = wav(new Uint8Array(10));
  const view = new DataView(file.buffer);
  assertEquals([file.length, view.getUint32(4, true), view.getUint32(40, true)], [54, 46, 10]);
});
