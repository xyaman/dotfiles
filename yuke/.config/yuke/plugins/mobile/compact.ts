import { ChatDocument, type ChatPresentation, type ChatPresentationOptions } from "yuke:chat";
import type { ToolEntry, Transcript } from "yuke:transcript";
import {
  type CanvasStyle,
  type Segment,
  type TextDocument,
  type TextItem,
  type TextRow,
  type TextSection,
  wrap,
} from "yuke:tui";

/** Whether a chat of `width` columns is compact, and a number that grows when that answer can change. */
export interface CompactRule {
  readonly compact: (width: number) => boolean;
  readonly generation: () => number;
}

/** One run of tool calls and thoughts between two other items. */
interface Group {
  /** The id of its first tool, or `undefined` for a run of thoughts. */
  readonly head: string | undefined;
  readonly tools: ToolEntry[];
}

/** One row of styled parts. */
type Parts = readonly (readonly [string, CanvasStyle | undefined])[];

/**
 * The chat on a narrow screen: each run of tool calls is one wrapped summary. Results, diffs, and thoughts stay hidden. At another width, each item is the item of the bundled chat.
 */
export class CompactPresentation implements ChatPresentation {
  readonly #inner: ChatDocument;
  readonly #rule: CompactRule;
  readonly #cache = new WeakMap<TextItem, { readonly key: string; readonly item: TextItem }>();
  /** The look of the last render. */
  #compact = false;

  /**
   * @param {ChatPresentationOptions} options The options of the chat.
   * @param {CompactRule} rule When the chat is compact.
   */
  constructor(options: ChatPresentationOptions, rule: CompactRule) {
    this.#inner = new ChatDocument(options.id, options.folds, options.images);
    this.#rule = rule;
  }

  get folds(): [string, boolean][] {
    return this.#inner.folds;
  }

  /**
   * A compact chat has no folds.
   * @param {Transcript} transcript The shown transcript.
   * @param {string} id The item id.
   * @returns {boolean} Whether the item has a fold.
   */
  toggle(transcript: Transcript, id: string): boolean {
    return !this.#compact && this.#inner.toggle(transcript, id);
  }

  /**
   * Opens or folds the tools of the bundled chat. A compact chat has no folds.
   * @param {Transcript} transcript The shown transcript.
   */
  toggleTools(transcript: Transcript): void {
    if (!this.#compact) this.#inner.toggleTools(transcript);
  }

  /**
   * @param {Transcript} transcript The shown transcript.
   * @returns {TextDocument} The document of the bundled chat, with groups for a narrow chat.
   */
  project(transcript: Transcript): TextDocument {
    const document = this.#inner.project(transcript);
    const entries = new Map(transcript.entries.map((entry) => [entry.id, entry]));

    // Group each run of tools and thoughts.
    const groups = new Map<string, Group>();
    let group: { head: string | undefined; tools: ToolEntry[] } | undefined;
    for (const item of document.items) {
      const entry = entries.get(item.id);
      if (entry?.kind !== "tool" && entry?.kind !== "reasoning") {
        group = undefined;
        continue;
      }
      group ??= { head: undefined, tools: [] };
      if (entry.kind === "tool") {
        group.head ??= entry.id;
        group.tools.push(entry);
      }
      groups.set(item.id, group);
    }

    const generation = this.#rule.generation();
    const items = document.items.map((item) => {
      const itemGroup = groups.get(item.id);
      if (itemGroup === undefined) return item;

      const summary = item.id === itemGroup.head ? summarize(itemGroup.tools) : undefined;
      const key = JSON.stringify([generation, summary]);
      const cached = this.#cache.get(item);
      if (cached?.key === key) return cached.item;

      const compactRows: TextSection[] = [];
      if (summary !== undefined) {
        compactRows.push(this.#narrow("mobile.gap", "", () => [{ segments: [], join: "\n" }]));
        compactRows.push(this.#narrow("mobile.summary", text(summary), (w) => rows(summary, w)));
      }

      const wrapped: TextItem = { id: item.id, sections: [...item.sections.map((s) => this.#wide(s)), ...compactRows] };
      this.#cache.set(item, { key, item: wrapped });
      return wrapped;
    });
    return { id: document.id, items };
  }

  /**
   * @param {TextSection} section A section of the bundled chat.
   * @returns {TextSection} The section, hidden in a compact chat.
   */
  #wide(section: TextSection): TextSection {
    const render = section.render ?? ((width: number) => plain(section.text, width));
    return {
      id: section.id,
      kind: section.kind,
      text: section.text,
      render: (width) => (this.#check(width) ? [] : render(width)),
    };
  }

  /**
   * @param {string} id The section id.
   * @param {string} sectionText The text of the section.
   * @param {(width: number) => readonly TextRow[]} render The rows in a compact chat.
   * @returns {TextSection} A section that shows only in a compact chat.
   */
  #narrow(id: string, sectionText: string, render: (width: number) => readonly TextRow[]): TextSection {
    return { id, kind: "text", text: sectionText, render: (width) => (this.#check(width) ? render(width) : []) };
  }

  /**
   * @param {number} width The width of a render.
   * @returns {boolean} Whether that render is compact.
   */
  #check(width: number): boolean {
    this.#compact = this.#rule.compact(width);
    return this.#compact;
  }
}

/**
 * @param {readonly ToolEntry[]} tools The tools of a group.
 * @returns {Parts} The summary: counts, changed lines, failures, and the running tool.
 */
function summarize(tools: readonly ToolEntry[]): Parts {
  const parts: [string, CanvasStyle | undefined][] = [["│ ", { fg: "accent", bold: true }]];

  const counts = new Map<string, number>();
  for (const tool of tools) {
    const name = tool.status === "preparing" ? "tool" : tool.name.trim() || "tool";
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  const words = [...counts].map(([name, count]) => `${name} × ${count}`);
  parts.push([words.join(" · "), { fg: "accent" }]);

  const lines = tools.map(diffLines).reduce((sum, next) => [sum[0] + next[0], sum[1] + next[1]], [0, 0]);
  if (lines[0] > 0) parts.push([` +${lines[0]}`, { fg: "accent" }]);
  if (lines[1] > 0) parts.push([` −${lines[1]}`, { fg: "danger" }]);

  const failed = tools.filter((tool) => tool.result?.isError === true).length;
  if (failed > 0) parts.push([` · ${failed} failed`, { fg: "danger" }]);

  const active = tools.findLast((tool) => tool.status === "running" || tool.status === "waiting");
  if (active !== undefined) parts.push([` · ${active.status}`, { fg: "accent", italic: true }]);
  return parts;
}

/**
 * @param {ToolEntry} tool A tool call.
 * @returns {[number, number]} The added and the removed lines of its diffs.
 */
function diffLines(tool: ToolEntry): [number, number] {
  let added = 0;
  let removed = 0;
  for (const block of tool.display) {
    if (block.kind !== "diff") continue;
    for (const line of block.patch.split("\n")) {
      if (line.startsWith("+")) added += 1;
      else if (line.startsWith("-")) removed += 1;
    }
  }
  return [added, removed];
}

/**
 * @param {Parts} parts The parts of a row.
 * @returns {string} Their text.
 */
function text(parts: Parts): string {
  return parts.map((part) => part[0]).join("");
}

/**
 * @param {Parts} parts The styled summary, starting with its gutter.
 * @param {number} width The columns of each row.
 * @returns {TextRow[]} Wrapped rows with a gutter and the original styles.
 */
function rows(parts: Parts, width: number): TextRow[] {
  const gutter = parts[0];
  if (gutter === undefined || width <= 0) return [];
  const prefix = width > 2 ? gutter[0] : "";
  const content = parts.slice(1);
  const source = text(content);
  const wrapped = wrap(source, Math.max(1, width - prefix.length));
  return wrapped.map((line, index) => {
    const segments: Segment[] = [{ text: prefix, style: gutter[1], copy: false }];
    let offset = 0;
    for (const part of content) {
      const start = Math.max(0, line.start - offset);
      const end = Math.min(part[0].length, line.end - offset);
      if (start < end) segments.push({ text: part[0].slice(start, end), style: part[1] });
      offset += part[0].length;
    }
    return {
      segments,
      join: line.soft ? source.slice(line.end, wrapped[index + 1]?.start ?? line.end) : "\n",
    };
  });
}

/**
 * @param {string} source A plain text.
 * @param {number} width The columns of a row.
 * @returns {TextRow[]} Its wrapped rows.
 */
function plain(source: string, width: number): TextRow[] {
  return wrap(source, width).map((r) => ({
    segments: [{ text: source.slice(r.start, r.end), source: { kind: "text", from: r.start, to: r.end } }],
    join: r.soft ? "" : "\n",
  }));
}
