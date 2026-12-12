import type { PluginContext } from "yuke:plugins";
import type { Infer, ObjectSchema } from "yuke:tools";
import { measure, stack, TextView, type CanvasStyle, type Segment, type TextItem, type TextRow, type View } from "yuke:tui";
import { loadClaude } from "./claude.ts";
import { loadCodex } from "./codex.ts";

/** The plan usage of one provider. */
export type Usage = {
  title: string;
  plan: string | null;
  windows: UsageWindow[];
  note?: string | undefined;
  credits?: string | undefined;
};

/** One rate-limit window. A null percent shows as "—", never 0%. */
export type UsageWindow = {
  label: string;
  percent: number | null;
  /** The reset time, in ms. */
  resetsAt: number | null;
  /** The window length, in ms. */
  length: number;
};

type Provider = {
  name: string;
  load: (signal: AbortSignal) => Promise<Usage | undefined>;
};

type State =
  | { kind: "loading" }
  | { kind: "done"; usage: Usage | undefined }
  | { kind: "error"; message: string };

export const optionsSchema = {
  type: "object",
  properties: {
    url: { type: "string", description: "The yuke-claude-bridge base URL. Default: http://127.0.0.1:4123/v1." },
  },
} as const satisfies ObjectSchema;

const CACHE_MS = 5 * 60 * 1000;
/** The widest a section draws, so bars and text line up on a wide screen. */
const MAX_WIDTH = 64;

/**
 * Adds `/usage`: a dialog with the Claude and Codex plan usage.
 * @param ctx the plugin context
 */
export function apply(ctx: PluginContext<Infer<typeof optionsSchema>>): void {
  const tui = ctx.get("tui");
  if (!tui) return;

  const url = ctx.options.url ?? "http://127.0.0.1:4123/v1";
  const providers: Provider[] = [
    { name: "Claude", load: (signal) => loadClaude(url, signal) },
    { name: "Codex", load: (signal) => loadCodex(`${ctx.dataDir}/../../auth.json`, signal) },
  ];
  const cache = new Map<string, { at: number; usage: Usage | undefined }>();


  tui.commands.add({
    name: "usage",
    slash: "usage",
    description: "Show Claude and Codex plan usage",
    run: () => {
      const states = new Map<string, State>();
      const view = new TextView({ document: { id: "usage", items: [] } });

      const show = (): void => {
        view.setDocument({ id: "usage", items: document(providers, states, Date.now()) });
        tui.requestFrame();
      };

      const load = (force: boolean): void => {
        for (const provider of providers) {
          const hit = cache.get(provider.name);
          if (!force && hit && Date.now() - hit.at < CACHE_MS) {
            states.set(provider.name, { kind: "done", usage: hit.usage });
            continue;
          }

          states.set(provider.name, { kind: "loading" });
          provider.load(dialog.signal).then(
            (usage) => {
              cache.set(provider.name, { at: Date.now(), usage });
              states.set(provider.name, { kind: "done", usage });
              show();
            },
            (err: unknown) => {
              if (dialog.signal.aborted) return;
              states.set(provider.name, { kind: "error", message: err instanceof Error ? err.message : String(err) });
              show();
            },
          );
        }

        show();
      };

      // A straight line under the title sets the dialog apart from the chat.
      const rule: View = { draw: (canvas) => canvas.text(0, 0, "─".repeat(canvas.width), "chat.rule") };

      const dialog = tui.dialog({
        title: "Usage",
        body: stack("column", [{ view: rule, size: 1 }, { view, size: "fill" }]),
        scroll: view.scroll,
        rows: Math.max(8, Math.min(24, tui.size.height - 2)),
        keys: [
          { key: "r", label: "refresh", run: () => load(true) },
          { key: "esc", label: "close", run: () => dialog.close() },
        ],
      });

      load(false);
    },
  });
}

/**
 * @param providers the providers, in dialog order
 * @param states the state of each provider
 * @param now the time the rows show, in ms
 * @returns one item per provider that has something to show
 */
function document(providers: Provider[], states: Map<string, State>, now: number): TextItem[] {
  const items: TextItem[] = [];
  for (const provider of providers) {
    const state = states.get(provider.name);
    if (!state || (state.kind === "done" && !state.usage)) continue;

    items.push({
      id: provider.name,
      sections: [{ id: "body", kind: "text", text: provider.name, render: (width) => rows(provider.name, state, width, now) }],
    });
  }

  if (items.length === 0 && [...states.values()].every((s) => s.kind === "done")) {
    const text = "No usage to show: the Claude bridge does not run, and yuke has no Codex login.";
    items.push({ id: "empty", sections: [{ id: "body", kind: "text", text }] });
  }

  return items;
}

/**
 * Draws one provider: a heading, then three rows per window.
 * @param name the provider name
 * @param state its state
 * @param screenWidth the width in cells
 * @param now the time the rows show, in ms
 */
function rows(name: string, state: State, screenWidth: number, now: number): TextRow[] {
  const width = Math.min(screenWidth, MAX_WIDTH);
  const out: TextRow[] = [];
  const line = (...segments: Segment[]) => out.push({ segments, join: "\n" });
  const spread = (left: Segment, right: Segment) =>
    line(left, { text: " ".repeat(Math.max(1, width - measure(left.text) - measure(right.text))) }, right);

  if (state.kind !== "done" || !state.usage) {
    const text = state.kind === "error" ? state.message : "loading…";
    spread({ text: name, style: ["chat.title", "chat.subject"] }, { text, style: state.kind === "error" ? "dialog.error" : "chat.meta" });
    line({ text: "" });
    return out;
  }

  const usage = state.usage;
  const title = usage.plan ? `${usage.title} · ${usage.plan}` : usage.title;
  spread({ text: title, style: ["chat.title", "chat.subject"] }, { text: usage.note ?? "", style: "chat.meta" });
  if (usage.credits) line({ text: usage.credits, style: "chat.meta" });

  for (const w of usage.windows) {
    const level: CanvasStyle = w.percent === null ? "chat.meta"
      : w.percent >= 90 ? { fg: "danger" }
      : w.percent >= 75 ? { fg: "warn" }
      : { fg: "accent" };

    spread({ text: w.label, style: "chat.title" }, { text: w.percent === null ? "—" : `${Math.round(w.percent)}% used`, style: level });

    if (w.percent === null) {
      line({ text: "┄".repeat(width), style: "chat.meta" });
    } else {
      const cells = (Math.min(100, w.percent) / 100) * width;
      const full = Math.floor(cells);
      const part = " ▏▎▍▌▋▊▉"[Math.floor((cells - full) * 8)]!.trim();
      const fill = "█".repeat(full) + part;
      line({ text: fill, style: level }, { text: "░".repeat(width - measure(fill)), style: "chat.meta" });
    }

    spread({ text: resets(w.resetsAt, now), style: "chat.meta" }, { text: pace(w, now), style: "chat.meta" });
  }

  line({ text: "" });
  return out;
}

/**
 * @param at the reset time in ms, or null
 * @param now the current time in ms
 * @returns such as "Resets in 1h 17m · 13:40" or "Resets in 2d 8h · Wed 20:59"
 */
function resets(at: number | null, now: number): string {
  if (at === null) return "No reset time";

  const minutes = Math.max(0, Math.round((at - now) / 60000));
  const left = minutes >= 1440 ? `${Math.floor(minutes / 1440)}d ${Math.floor((minutes % 1440) / 60)}h`
    : minutes >= 60 ? `${Math.floor(minutes / 60)}h ${minutes % 60}m`
    : `${minutes}m`;

  const date = new Date(at);
  const clock = `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
  const today = date.toDateString() === new Date(now).toDateString();
  const day = today ? "" : `${["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][date.getDay()]} `;
  return `Resets in ${left} · ${day}${clock}`;
}

/**
 * The usage an even pace would give by now: the share of the window that has passed.
 * @param w the window
 * @param now the current time in ms
 * @returns such as "Expected 70%", or "" without data
 */
function pace(w: UsageWindow, now: number): string {
  if (w.resetsAt === null) return "";

  const elapsed = 1 - (w.resetsAt - now) / w.length;
  if (elapsed < 0 || elapsed > 1) return "";

  return `Expected ${Math.round(elapsed * 100)}%`;
}
