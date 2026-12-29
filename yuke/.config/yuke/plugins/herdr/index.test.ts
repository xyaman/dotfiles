import { assert, assertEquals, createFrame, createHost, listenOnTemporarySocket, reply, test } from "yuke:test";
import type { TuiContext } from "yuke:plugins";
import type { QuestionAnswer } from "yuke:protocol";
import { report } from "./index.ts";

test("reports idle, working, blocked, and releases its label on exit", async () => {
  using server = listenOnTemporarySocket();
  const requests: {
    id: string;
    method: string;
    params: {
      state?: string;
      seq: number;
      pane_id: string;
      source: string;
      agent: string;
      agent_session_id?: string;
      resume_argv?: string[];
    };
  }[] = [];
  let stopped = false;
  let tui: TuiContext | undefined;
  const serve = async () => {
    while (!stopped) {
      try {
        using socket = await server.accept();
        const reader = socket.readable.getReader();
        let text = "";
        while (!text.includes("\n")) {
          const chunk = await reader.read();
          assert(!chunk.done);
          text += new TextDecoder().decode(chunk.value);
        }
        reader.releaseLock();
        const request = JSON.parse(text);
        requests.push(request);
        // Exercise partial-frame reads.
        const response = JSON.stringify({ id: request.id, result: { type: "ok" } }) + "\n";
        await socket.write(new TextEncoder().encode(response.slice(0, 5)));
        await socket.write(new TextEncoder().encode(response.slice(5)));
      } catch (error) { if (!stopped) throw error; }
    }
  };
  const serving = serve();
  // The reports travel over a unix socket, so waitForSettled cannot see them. Poll until they arrive.
  const waitFor = async (predicate: () => boolean) => {
    for (let i = 0; i < 300 && !predicate(); i++) await new Promise(resolve => setTimeout(resolve, 5));
    assert(predicate(), "report did not arrive");
  };
  let answer: ((value: QuestionAnswer[]) => void) | undefined;
  using frame = createFrame({ width: 40, height: 10 });
  try {
    const host = await createHost({
      frame,
      plugins: [{
        name: "herdr-test",
        tui: { apply: ctx => { tui = ctx; return report(ctx, server.addr.path, "test-pane"); } },
        server: { session(s) {
          s.tools.add({
            name: "ask_test", description: "Ask", concurrency: "serial",
            inputSchema: { type: "object", properties: {} },
            async execute(_, { signal }) {
              await s.ask({ questions: [{ id: "continue", header: "Confirm", question: "Continue?", options: [], other: true }] }, { signal });
              return "done";
            },
          });
        } },
      }],
      replies: [reply.toolCalls([{ name: "ask_test", args: {} }]), reply.text("done")],
      onQuestion: () => new Promise(resolve => { answer = resolve; }),
    });
    try {
      await waitFor(() => requests.some(r => r.params.state === "idle"));
      const session = await host.openSession();
      // The terminal part hears only the sessions that its terminal opened, as the chat does.
      await tui!.get("sessions").open(session.id, { tail: 0, onEvent() {} });
      await waitFor(() => requests.some(r => r.params.agent_session_id === session.id));
      // A state that changes during a report joins the next one, so the answer of this report must arrive first.
      await new Promise(resolve => setTimeout(resolve, 20));
      const sending = session.sendMessage("work");
      await waitFor(() => requests.some(r => r.params.state === "blocked") && answer !== undefined);
      assert(requests.some(r => r.params.state === "working"));
      answer!([{ id: "continue", values: [], other: "yes" }]);
      await sending;
      await waitFor(() => requests.at(-1)?.params.state === "idle");
      const resumed = requests.find(r => r.params.agent_session_id === session.id);
      assertEquals(resumed?.params.resume_argv, ["yuke", "-r", session.id]);
      // The report before the open of a session names none.
      assertEquals(requests[0]?.params.agent_session_id, undefined);
    } finally { await host.close(); }
    assertEquals(requests.at(-1)?.method, "pane.release_agent");
    for (let i = 0; i < requests.length; i++) {
      const params = requests[i]!.params;
      assertEquals(params.pane_id, "test-pane");
      assertEquals(params.source, "custom:yuke");
      assertEquals(params.agent, "yuke");
      if (i) assert(params.seq > requests[i - 1]!.params.seq);
    }
  } finally {
    stopped = true;
    server.close();
    await serving;
  }
});

test("unavailable Herdr never blocks startup or shutdown", async () => {
  using frame = createFrame({ width: 40, height: 10 });
  const host = await createHost({ frame, plugins: [{
    name: "herdr-test", tui: { apply: ctx => report(ctx, "/tmp/yuke-herdr-missing-test.sock", "test-pane") },
  }] });
  await host.openSession();
  await host.close();
});
