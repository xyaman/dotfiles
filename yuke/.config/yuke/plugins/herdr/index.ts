import { connect } from "yuke:net";
import type { Cleanup, PluginContext } from "yuke:plugins";
import type { SessionState, InteractionId } from "yuke:protocol";
import { env } from "yuke:process";

const timeoutMs = 250;
const frameLimit = 4096;
const maxAttempts = 3;

type State = "idle" | "working" | "blocked";

/** What Herdr shows of the pane: the state, and the root session that `yuke -r` resumes after a restart of Herdr. */
type Report = { readonly state: State; readonly root: string | undefined };

/** The key of `report`, so a change of the state or of the root sends a new report. */
const keyOf = (report: Report): string => `${report.state} ${report.root ?? ""}`;

export function apply(ctx: PluginContext): Cleanup | undefined {
  if (env.get("HERDR_ENV") !== "1" || env.get("AI_AGENT") || env.get("CLAUDECODE")) return undefined;
  if (!ctx.get("tui")) return undefined;
  const path = env.get("HERDR_SOCKET_PATH");
  const pane = env.get("HERDR_PANE_ID");
  if (!path || !pane) return undefined;
  return report(ctx, path, pane);
}

export function report(ctx: PluginContext, path: string, pane: string): Cleanup {
  const sessions = new Map<string, { state: SessionState; interactions: Set<InteractionId> }>();
  // The open sessions without a parent, oldest first. The TUI shows the newest one.
  const roots: string[] = [];
  let id = 0;
  let seq = 0;
  let attempts = 0;
  let retry: number | undefined;
  let desired: Report = { state: "idle", root: undefined };
  let acknowledged = "";
  let active: Promise<void> | undefined;

  async function request(
    method: string,
    params: Record<string, string | readonly string[]>,
    cleanup = false,
  ): Promise<void> {
    const requestId = String(++id);
    // Herdr keeps seq across reporter restarts.
    seq = Math.max(seq + 1, Date.now());
    const signal = AbortSignal.any([
      AbortSignal.timeout(timeoutMs),
      ...(cleanup ? [] : [ctx.signal]),
    ]);
    using socket = await connect({ transport: "unix", path, signal });
    await socket.write(new TextEncoder().encode(JSON.stringify({
      id: requestId, method, params: { pane_id: pane, source: "custom:yuke", agent: "yuke", seq, ...params },
    }) + "\n"));
    const reader = socket.readable.getReader();
    const frame = new Uint8Array(frameLimit);
    let used = 0;
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) throw new Error("Incomplete Herdr response");
        for (const byte of value) {
          if (byte === 10) {
            const response = JSON.parse(new TextDecoder().decode(frame.subarray(0, used)));
            if (!response || response.id !== requestId || "error" in response || response.result?.type !== "ok") {
              throw new Error("Invalid Herdr response");
            }
            return;
          }
          if (used === frameLimit) throw new Error("Herdr response exceeds the byte limit");
          frame[used++] = byte;
        }
      }
    } finally {
      reader.releaseLock();
    }
  }

  function schedule(): void {
    if (ctx.signal.aborted || active || retry !== undefined || keyOf(desired) === acknowledged || attempts >= maxAttempts) return;
    const sent = desired;
    const root = sent.root;
    const resume = root === undefined ? {} : { agent_session_id: root, resume_argv: ["yuke", "-r", root] };
    let failure: unknown;
    attempts++;
    active = request("pane.report_agent", { state: sent.state, ...resume })
      .then(() => { acknowledged = keyOf(sent); }, error => { acknowledged = ""; failure = error; })
      .then(() => {
        active = undefined;
        if (ctx.signal.aborted || keyOf(desired) === acknowledged) return;
        if (desired !== sent) schedule();
        else if (attempts < maxAttempts) retry = setTimeout(() => { retry = undefined; schedule(); }, timeoutMs);
        else ctx.notify("warn", `Herdr report failed: ${String(failure)}`);
      });
  }

  function refresh(): void {
    const values = [...sessions.values()];
    const state: State = values.some(s => s.interactions.size > 0) ? "blocked"
      : values.some(s => s.state === "running") ? "working" : "idle";
    // Without an open root, as after /new and before its first message, the last root stays the one to resume.
    const next = { state, root: roots.at(-1) ?? desired.root };
    if (keyOf(next) !== keyOf(desired)) {
      desired = next;
      attempts = 0;
      clearTimeout(retry);
      retry = undefined;
    }
    schedule();
  }

  ctx.addListener("session.opened", ({ sessionId, parent, state, interactions }) => {
    sessions.set(sessionId, { state, interactions: new Set(interactions) });
    if (parent === undefined) roots.push(sessionId);
    refresh();
  });
  ctx.addListener("session.closed", ({ sessionId }) => {
    sessions.delete(sessionId);
    const at = roots.indexOf(sessionId);
    if (at >= 0) roots.splice(at, 1);
    refresh();
  });
  ctx.addListener("session.update", ({ sessionId, update }) => {
    const session = sessions.get(sessionId);
    if (!session) return;
    switch (update.kind) {
      case "state": session.state = update.state; break;
      case "interactionRequested": session.interactions.add(update.interactionId); break;
      case "interactionClosed": session.interactions.delete(update.interactionId); break;
      default: return;
    }
    refresh();
  });
  refresh();

  return async () => {
    clearTimeout(retry);
    await active;
    // The plugin signal is already aborted during cleanup.
    try { await request("pane.release_agent", {}, true); } catch {}
  };
}
