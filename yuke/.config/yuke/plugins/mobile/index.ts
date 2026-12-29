import { readTextFile } from "yuke:fs";
import type { Cleanup, TuiContext } from "yuke:plugins";
import { Command, env } from "yuke:process";
import type { Infer, ObjectSchema } from "yuke:tools";
import { CompactPresentation, type CompactRule } from "./compact.ts";
import { ownerChange } from "./rex.ts";
import { addVoiceButtons, rexRecorder } from "./voice.ts";

export const optionsSchema = {
  type: "object",
  properties: {
    mode: {
      type: "string",
      enum: ["auto", "on", "off"],
      description: "auto: compact while an iPhone drives the Rex terminal. on, off: always, never.",
    },
    maxWidth: { type: "integer", minimum: 20, description: "The widest chat that auto makes compact. Default 100." },
    voiceUrl: {
      type: "string",
      description: "The transcription endpoint of SPEAK. Default: the line in the file voice-url of the plugin data folder.",
    },
    recorder: {
      type: "array",
      items: { type: "string" },
      description: "The command that writes 16 kHz mono 16-bit PCM to stdout. Default: ffmpeg on Rex Microphone.",
    },
  },
} as const satisfies ObjectSchema;

type Options = Infer<typeof optionsSchema>;
type Mode = "auto" | "on" | "off";

const retryMs = 5000;
const commandTimeoutMs = 5000;

/**
 * Shows a compact chat on a phone.
 * @param {TuiContext<Options>} ctx The plugin context.
 * @returns {Cleanup | undefined} Nothing to clean: the host owns each registration.
 */
export function apply(ctx: TuiContext<Options>): Cleanup | undefined {
  const tui = ctx.tui;
  const chat = ctx.get("chat");
  if (chat === undefined) return undefined;

  const block = env.get("REX_BLOCK");
  const maxWidth = ctx.options.maxWidth ?? 100;
  let mode: Mode = ctx.options.mode ?? "auto";
  let phone = false;
  let generation = 0;
  const updates = new Set<() => void>();
  /**
   * @param {number} width The columns of the chat.
   * @returns {boolean} Whether the chat is compact.
   */
  const compact = (width: number): boolean => mode === "on" || (mode === "auto" && phone && width <= maxWidth);

  /** Draws the chat again after a change of the rule. */
  const changed = (): void => {
    generation += 1;
    for (const update of updates) update();
    tui.requestFrame();
  };

  const rule: CompactRule = { compact, generation: () => generation };
  chat.setPresentation((options) => {
    updates.add(options.requestUpdate);
    options.signal.addEventListener("abort", () => updates.delete(options.requestUpdate), { once: true });
    return new CompactPresentation(options, rule);
  });

  addVoiceButtons(ctx, chat, {
    recorder: ctx.options.recorder ?? rexRecorder,
    url: async () => ctx.options.voiceUrl ?? (await readTextFile(`${ctx.dataDir}/voice-url`)).trim(),
    visible: compact,
  });

  tui.commands.add({
    name: "toggle",
    description: "Compact chat for a phone: auto, on, or off",
    slash: "mobile",
    argumentHint: "<auto|on|off>",
    run: (args) => {
      const word = typeof args === "string" ? args.trim() : "";
      if (word !== "" && word !== "auto" && word !== "on" && word !== "off") {
        ctx.notify("warn", `Unknown mode ${word}: use auto, on, or off`);
        return false;
      }
      mode = word === "" ? (compact(tui.size.width) ? "off" : "on") : word;
      changed();
      ctx.notify("info", `Compact chat: ${mode}${mode === "auto" ? (phone ? " (iPhone)" : " (not an iPhone)") : ""}`);
      return undefined;
    },
  });

  if (block !== undefined)
    void followOwner(ctx, block, (next) => {
      if (next === phone) return;
      phone = next;
      changed();
    });
  return undefined;
}

/**
 * Follows the Rex client whose size the terminal of `block` takes, and tells whether it is an iPhone.
 * @param {TuiContext<Options>} ctx The plugin context.
 * @param {string} block The Rex block of yuke.
 * @param {(phone: boolean) => void} report Gets each answer.
 */
async function followOwner(
  ctx: TuiContext<Options>,
  block: string,
  report: (phone: boolean) => void,
): Promise<void> {
  const platforms = new Map<string, string>();

  /**
   * @param {string} owner A client id.
   * @returns {Promise<boolean>} Whether that client is an iPhone or an iPad.
   */
  const isPhone = async (owner: string): Promise<boolean> => {
    if (!platforms.has(owner)) {
      const list = JSON.parse(await rex(["client", "ls", "--json"], ctx.signal)) as RexClients;
      for (const client of list.clients) platforms.set(client.client_id, client.info?.platform ?? "");
    }
    return /^(ios|ipados|iphone)$/i.test(platforms.get(owner) ?? "");
  };

  while (!ctx.signal.aborted) {
    try {
      await using child = new Command("rex", {
        args: ["events", "-s", block, "--json"],
        cwd: "/",
        stderr: "null",
        signal: ctx.signal,
      }).spawn();
      const size = JSON.parse(await rex(["block", "call", "-b", block, "size"], ctx.signal)) as RexSize;
      report(typeof size.owner === "string" && (await isPhone(size.owner)));

      const decoder = new TextDecoder();
      let buffer = "";
      for await (const chunk of child.stdout) {
        buffer += decoder.decode(chunk, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";
        for (const line of lines) {
          const owner = ownerChange(line, block);
          if (owner !== undefined) report(owner !== null && (await isPhone(owner)));
        }
      }
      await child.status;
    } catch (error) {
      if (ctx.signal.aborted) return;
      ctx.notify("warn", `Rex owner check failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    await new Promise<void>((resolve) => {
      if (ctx.signal.aborted) return resolve();
      const finish = (): void => {
        clearTimeout(timer);
        ctx.signal.removeEventListener("abort", finish);
        resolve();
      };
      const timer = setTimeout(finish, retryMs);
      ctx.signal.addEventListener("abort", finish, { once: true });
    });
  }
}

interface RexClients {
  readonly clients: readonly { readonly client_id: string; readonly info?: { readonly platform?: string } }[];
}

interface RexSize {
  readonly owner: string | null;
}

/**
 * @param {readonly string[]} args The arguments of `rex`.
 * @param {AbortSignal} signal Stops the command.
 * @returns {Promise<string>} Its stdout.
 */
async function rex(args: readonly string[], signal: AbortSignal): Promise<string> {
  const output = await new Command("rex", {
    args,
    cwd: "/",
    signal: AbortSignal.any([signal, AbortSignal.timeout(commandTimeoutMs)]),
  }).output();
  if (!output.success)
    throw new Error(new TextDecoder().decode(output.stderr).trim() || `rex exited with ${output.code}`);
  return new TextDecoder().decode(output.stdout);
}
