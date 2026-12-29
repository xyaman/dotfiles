import type { Account } from "./store.ts";

/** The usage endpoint that the Codex CLI reads for `/status`. */
const USAGE_URL = "https://chatgpt.com/backend-api/wham/usage";

/** A rate-limit window of the answer; `reset_at` is in Unix seconds. */
type Window = { used_percent: number; limit_window_seconds: number; reset_at: number } | null;

/** The part of the `wham/usage` answer that the picker shows. */
type Answer = { rate_limit: { primary_window: Window; secondary_window: Window } | null };

/** The usage of an account: its windows, or the text of a failed request. */
export type Usage = { windows: { name: string; percent: number; resetAt: number }[]; error: string };

/**
 * The usage of an account. It never refreshes a login: an expired access token gives no windows, because a refresh
 * here would spend the refresh token that yuke keeps.
 * @param {Account} account The account.
 * @param {AbortSignal} signal Cancels the request.
 * @returns {Promise<Usage>} The usage.
 */
export async function fetchUsage(account: Account, signal: AbortSignal): Promise<Usage> {
  if (account.login.expires_at <= Date.now()) return { windows: [], error: "" };

  const headers: Record<string, string> = { authorization: `Bearer ${account.login.access_token}`, "user-agent": "codex-cli" };
  if (account.login.account_id) headers["chatgpt-account-id"] = account.login.account_id;

  const res = await fetch(USAGE_URL, { headers, signal });
  if (!res.ok) return { windows: [], error: `usage: ${res.status}` };

  const body = (await res.json()) as Answer;
  const windows = [body.rate_limit?.primary_window, body.rate_limit?.secondary_window].filter((w) => w) as NonNullable<Window>[];

  return {
    windows: windows.map((w) => ({ name: windowName(w.limit_window_seconds), percent: Math.round(w.used_percent), resetAt: w.reset_at * 1000 })),
    error: "",
  };
}

/**
 * The short usage text, such as "5h 12% ↻2h14m · week 40% ↻3d4h".
 * @param {Usage} usage The usage.
 * @param {number} now The current time in milliseconds.
 * @returns {string} The text.
 */
export function usageText(usage: Usage, now: number): string {
  if (usage.error) return usage.error;
  return usage.windows.map((w) => `${w.name} ${w.percent}% ↻${timeLeft(w.resetAt - now)}`).join(" · ");
}

/**
 * The short form of a duration.
 * @param {number} ms The duration in milliseconds.
 * @returns {string} Such as "3d4h", "2h14m", or "9m".
 */
function timeLeft(ms: number): string {
  const minutes = Math.max(0, Math.ceil(ms / 60000));
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor((minutes % 1440) / 60);
  if (days > 0) return `${days}d${hours}h`;
  if (hours > 0) return `${hours}h${minutes % 60}m`;
  return `${minutes}m`;
}

/**
 * The short name of a rate-limit window.
 * @param {number} seconds The window length.
 * @returns {string} Such as "5h" or "week".
 */
function windowName(seconds: number): string {
  if (seconds === 7 * 24 * 3600) return "week";
  return `${Math.round(seconds / 3600)}h`;
}
