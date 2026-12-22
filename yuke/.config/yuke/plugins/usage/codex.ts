import { readTextFile } from "yuke:fs";
import type { Usage, UsageWindow } from "./index.ts";

/** The usage endpoint that the Codex CLI reads for `/status`. */
const USAGE_URL = "https://chatgpt.com/backend-api/wham/usage";

type CodexWindow = { used_percent: number; limit_window_seconds: number; reset_at: number };

type CodexRateLimit = { primary_window: CodexWindow | null; secondary_window: CodexWindow | null } | null;

/** The part of the `wham/usage` answer that the dialog shows. */
type CodexUsage = {
  plan_type: string | null;
  rate_limit: CodexRateLimit;
  additional_rate_limits: { limit_name: string; rate_limit: CodexRateLimit }[] | null;
  rate_limit_reset_credits: { available_count: number } | null;
  credits?: unknown;
};

/** Formats the spendable credit balance, which is separate from free resets. */
function creditSummary(credits: unknown): string | undefined {
  if (typeof credits !== "object" || credits === null) return undefined;
  if ("unlimited" in credits && credits.unlimited === true) return "Unlimited credits";
  if (!("balance" in credits) || typeof credits.balance !== "string" || credits.balance.trim() === "") return undefined;

  const balance = Number(credits.balance);
  return Number.isFinite(balance) ? `${balance.toFixed(2)} credits remaining` : undefined;
}

/**
 * Reads Codex plan usage with yuke's `openai-codex` login.
 * @param authPath yuke's `auth.json`
 * @param signal cancels the request
 * @returns the usage, or undefined without a Codex login
 */
export async function loadCodex(authPath: string, signal: AbortSignal): Promise<Usage | undefined> {
  let login: { access_token: string; account_id: string; expires_at: number } | undefined;
  try {
    login = JSON.parse(await readTextFile(authPath))["openai-codex"];
  } catch {
    return undefined;
  }

  if (!login) return undefined;

  // yuke refreshes the token on its next Codex request; a refresh here would log yuke out.
  if (login.expires_at < Date.now()) throw new Error("the login expired: use a Codex model once, or /login");

  const res = await fetch(USAGE_URL, {
    headers: {
      authorization: `Bearer ${login.access_token}`,
      "chatgpt-account-id": login.account_id,
      "user-agent": "codex-cli",
    },
    signal,
  });
  if (!res.ok) throw new Error(`chatgpt.com answered ${res.status}`);

  const body = (await res.json()) as CodexUsage;

  const windows = codexWindows("", body.rate_limit);
  for (const extra of body.additional_rate_limits ?? []) {
    windows.push(...codexWindows(`${extra.limit_name} · `, extra.rate_limit));
  }

  const resets = body.rate_limit_reset_credits?.available_count ?? 0;
  return {
    title: "Codex",
    plan: body.plan_type ? body.plan_type[0]!.toUpperCase() + body.plan_type.slice(1) : null,
    windows,
    credits: creditSummary(body.credits),
    note: resets > 0 ? `${resets} free ${resets === 1 ? "reset" : "resets"} available` : undefined,
  };
}

/**
 * @param prefix the start of each label
 * @param limit the primary and secondary windows of one limit
 * @returns the windows that the limit has
 */
function codexWindows(prefix: string, limit: CodexRateLimit): UsageWindow[] {
  const windows: UsageWindow[] = [];
  for (const w of [limit?.primary_window, limit?.secondary_window]) {
    if (!w) continue;

    const name = w.limit_window_seconds === 5 * 3600 ? "Current session"
      : w.limit_window_seconds === 7 * 24 * 3600 ? "Weekly"
      : `${Math.round(w.limit_window_seconds / 3600)}h window`;
    windows.push({
      label: prefix + name,
      percent: w.used_percent,
      resetsAt: w.reset_at * 1000,
      length: w.limit_window_seconds * 1000,
    });
  }

  return windows;
}
