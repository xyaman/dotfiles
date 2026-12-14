import type { Account } from "./store.ts";

/** The usage endpoint that the Codex CLI reads for `/status`. */
const USAGE_URL = "https://chatgpt.com/backend-api/wham/usage";

type Window = { used_percent: number; limit_window_seconds: number } | null;

/** The part of the `wham/usage` answer that the picker shows. */
type Answer = { rate_limit: { primary_window: Window; secondary_window: Window } | null };

/**
 * The short usage of an account, such as "5h 12% · week 40%". It never refreshes a login: an expired access token gives
 * an empty text, because a refresh here would spend the refresh token that yuke keeps.
 * @param {Account} account The account.
 * @param {AbortSignal} signal Cancels the request.
 * @returns {Promise<string>} The text.
 */
export async function usageText(account: Account, signal: AbortSignal): Promise<string> {
  if (account.login.expires_at <= Date.now()) return "";

  const headers: Record<string, string> = { authorization: `Bearer ${account.login.access_token}`, "user-agent": "codex-cli" };
  if (account.login.account_id) headers["chatgpt-account-id"] = account.login.account_id;

  const res = await fetch(USAGE_URL, { headers, signal });
  if (!res.ok) return `usage: ${res.status}`;

  const body = (await res.json()) as Answer;
  const windows = [body.rate_limit?.primary_window, body.rate_limit?.secondary_window];

  return windows
    .filter((w) => w)
    .map((w) => `${windowName(w!.limit_window_seconds)} ${Math.round(w!.used_percent)}%`)
    .join(" · ");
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
