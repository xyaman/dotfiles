import type { ChatService, ChatView, ComposerView } from "yuke:chat";
import type { TuiContext } from "yuke:plugins";
import { type ChildProcess, Command } from "yuke:process";
import { type Canvas, type CanvasStyle, measure } from "yuke:tui";

/** Where the audio comes from, where it goes, and when the buttons show. */
export interface VoiceOptions {
  /** The program and its arguments. It writes 16 kHz mono 16-bit PCM to stdout until SIGINT. */
  readonly recorder: readonly string[];
  /** The transcription endpoint, compatible with the one of OpenAI. */
  readonly url: () => Promise<string>;
  /** Whether a chat of `width` columns shows the buttons. */
  readonly visible: (width: number) => boolean;
}

type State = "idle" | "starting" | "recording" | "writing";

const sampleRate = 16000;
const rowCount = 3;
const startTimeoutMs = 10_000;
const requestTimeoutMs = 60_000;

/** The default recorder: the microphone that Rex feeds from the phone. */
export const rexRecorder: readonly string[] = [
  "ffmpeg",
  ...["-nostdin", "-hide_banner", "-loglevel", "error"],
  ...["-f", "avfoundation", "-i", ":Rex Microphone"],
  ...["-t", "300", "-ar", String(sampleRate), "-ac", "1", "-f", "s16le", "-flush_packets", "1", "-"],
];

/**
 * Adds the buttons SPEAK and SEND below the composer.
 * @param {TuiContext<any>} ctx The plugin context.
 * @param {ChatService} chat The chat.
 * @param {VoiceOptions} options The options.
 */
export function addVoiceButtons(ctx: TuiContext<any>, chat: ChatService, options: VoiceOptions): void {
  const tui = ctx.tui;
  let state: State = "idle";
  let startedAt = 0;
  let child: ChildProcess | undefined;

  /** @param {State} next The new state. */
  const setState = (next: State): void => {
    state = next;
    tui.requestFrame();
  };

  /**
   * Records until a second tap, then puts the text in the composer.
   * @param {ChatView} view The chat that gets the text.
   */
  const speak = async (view: ChatView): Promise<void> => {
    setState("starting");
    let ticker: ReturnType<typeof setInterval> | undefined;
    try {
      const url = await options.url();
      const audio = await record(options.recorder, ctx.signal, {
        spawned: (spawned) => {
          child = spawned;
        },
        started: () => {
          startedAt = Date.now();
          setState("recording");
          ticker = setInterval(() => tui.requestFrame(), 1000);
        },
      });

      if (audio.every((byte) => byte === 0)) {
        ctx.notify("warn", "No sound from the phone. In Rex on the phone, turn on Settings > Developer Mode > Microphone");
        return;
      }

      setState("writing");
      const text = await transcribe(url, audio, ctx.signal);
      if (text === "") {
        ctx.notify("info", "No words heard");
        return;
      }
      const caret = view.composer.caret;
      const before = view.composer.state.text.slice(0, caret);
      view.composer.replace(caret, caret, before === "" || /\s$/.test(before) ? text : ` ${text}`);
    } catch (error) {
      if (!ctx.signal.aborted) ctx.notify("warn", `Voice: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      clearInterval(ticker);
      child = undefined;
      if (!ctx.signal.aborted) setState("idle");
    }
  };

  /** @param {ChatView} view The chat of the button. */
  const tapSpeak = (view: ChatView): void => {
    if (state === "idle") void speak(view);
    else if (state === "recording") child?.kill("SIGINT");
  };

  /** @returns {string} The label of the left button. */
  const label = (): string => {
    if (state === "starting") return "Starting…";
    if (state === "writing") return "Writing…";
    if (state === "idle") return "●  SPEAK";
    const seconds = Math.floor((Date.now() - startedAt) / 1000);
    return `■  STOP ${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
  };

  chat.addComposerView("below", (_mount, view): ComposerView => {
    let width = 0;
    return {
      focusOnPress: false,
      heightFor: (columns) => (options.visible(columns) ? rowCount : 0),
      draw: (canvas) => {
        width = canvas.width;
        const half = Math.floor(width / 2);
        const active = state === "recording";
        drawButton(canvas.region(0, 0, half, rowCount), label(), { fg: active ? "danger" : "accent", bold: true, reverse: active });
        drawButton(canvas.region(half, 0, width - half, rowCount), "↑  SEND", { fg: "accent", bold: true });
      },
      onMouse: (event) => {
        if (event.button !== "left" || event.action !== "press") return false;
        if (event.column < Math.floor(width / 2)) tapSpeak(view);
        else if (state === "idle") tui.commands.run("chat:send");
        return true;
      },
    };
  });
}

/**
 * @param {Canvas} canvas The cells of the button.
 * @param {string} label Its text.
 * @param {CanvasStyle} style Its look.
 */
function drawButton(canvas: Canvas, label: string, style: CanvasStyle): void {
  const inner = Math.max(0, canvas.width - 2);
  const left = Math.max(0, Math.floor((inner - measure(label)) / 2));
  const right = Math.max(0, inner - left - measure(label));
  canvas.text(0, 0, `╭${"─".repeat(inner)}╮`, style);
  canvas.text(0, 1, `│${" ".repeat(left)}${label}${" ".repeat(right)}│`, style);
  canvas.text(0, 2, `╰${"─".repeat(inner)}╯`, style);
}

/**
 * Runs the recorder until it ends.
 * @param {readonly string[]} recorder The program and its arguments.
 * @param {AbortSignal} signal Stops it.
 * @param {{ spawned: (child: ChildProcess) => void; started: () => void }} events `started` runs at the first audio.
 * @returns {Promise<Uint8Array>} The PCM audio.
 */
async function record(
  recorder: readonly string[],
  signal: AbortSignal,
  events: { readonly spawned: (child: ChildProcess) => void; readonly started: () => void },
): Promise<Uint8Array> {
  const start = new AbortController();
  let ended = false;
  const timer = setTimeout(() => start.abort(), startTimeoutMs);
  try {
    const child = new Command(recorder[0] ?? "", {
      args: recorder.slice(1),
      cwd: "/",
      signal: AbortSignal.any([signal, start.signal]),
    }).spawn();
    events.spawned(child);
    const errors = new Response(child.stderr).text();

    const chunks: Uint8Array[] = [];
    for await (const chunk of child.stdout) {
      if (chunks.length === 0) {
        clearTimeout(timer);
        events.started();
      }
      chunks.push(chunk);
    }
    await child.status;
    ended = true;

    if (chunks.length === 0) {
      if (start.signal.aborted) throw new Error("the microphone did not start");
      throw new Error((await errors).trim().split("\n").at(-1) || "the recorder gave no audio");
    }
    return concat(chunks);
  } finally {
    clearTimeout(timer);
    if (!ended) start.abort();
  }
}

/**
 * @param {string} url The transcription endpoint.
 * @param {Uint8Array} audio The PCM audio.
 * @param {AbortSignal} signal Stops the request.
 * @returns {Promise<string>} The text, or an empty text.
 */
async function transcribe(url: string, audio: Uint8Array, signal: AbortSignal): Promise<string> {
  const boundary = `yuke-${Math.random().toString(36).slice(2)}${Date.now()}`;
  const encoder = new TextEncoder();
  const head = `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="voice.wav"\r\nContent-Type: audio/wav\r\n\r\n`;
  const response = await fetch(url, {
    method: "POST",
    headers: { "content-type": `multipart/form-data; boundary=${boundary}` },
    body: concat([encoder.encode(head), wav(audio), encoder.encode(`\r\n--${boundary}--\r\n`)]),
    signal: AbortSignal.any([signal, AbortSignal.timeout(requestTimeoutMs)]),
  });
  if (!response.ok) throw new Error(`the transcription failed with ${response.status}`);
  const result = (await response.json()) as { readonly text?: string };
  return (result.text ?? "").trim();
}

/**
 * @param {Uint8Array} audio 16 kHz mono 16-bit PCM.
 * @returns {Uint8Array} A WAV file.
 */
export function wav(audio: Uint8Array): Uint8Array {
  const encoder = new TextEncoder();
  const header = new Uint8Array(44);
  const view = new DataView(header.buffer);
  header.set(encoder.encode("RIFF"), 0);
  view.setUint32(4, 36 + audio.length, true);
  header.set(encoder.encode("WAVEfmt "), 8);
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  header.set(encoder.encode("data"), 36);
  view.setUint32(40, audio.length, true);
  return concat([header, audio]);
}

/**
 * @param {readonly Uint8Array[]} parts The parts.
 * @returns {Uint8Array} The parts in one array.
 */
function concat(parts: readonly Uint8Array[]): Uint8Array<ArrayBuffer> {
  const all = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    all.set(part, offset);
    offset += part.length;
  }
  return all;
}
