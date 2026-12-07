import type { Usage, UsageWindow } from "./index.ts";

const HOUR = 60 * 60 * 1000;

/** The bridge's `GET /v1/usage` answer. */
type BridgeUsage = {
  available: boolean;
  subscription: string | null;
  five_hour: { percent: number; resets_at: string | null } | null;
  seven_day: { percent: number; resets_at: string | null } | null;
  limits: { kind: string; group: string; model: string | null; percent: number; resets_at: string | null }[];
  stale: boolean;
  error: string | null;
};

/**
 * Reads Claude plan usage from yuke-claude-bridge.
 * @param url the bridge base URL, such as `http://127.0.0.1:4123/v1`
 * @param signal cancels the request
 * @returns the usage, or undefined when the bridge does not run or the login has no plan limits
 */
export async function loadClaude(url: string, signal: AbortSignal): Promise<Usage | undefined> {
  let res: Response;
  try {
    res = await fetch(`${url}/usage`, { signal });
  } catch (err) {
    if (signal.aborted) throw err;
    return undefined;
  }

  if (!res.ok) throw new Error(`the bridge answered ${res.status}; update it for GET /v1/usage`);

  const body = (await res.json()) as BridgeUsage;
  if (!body.available) {
    if (body.error) throw new Error(body.error);
    return undefined;
  }

  const windows: UsageWindow[] = body.limits.map((limit) => ({
    label: limit.kind === "session" ? "Current session"
      : limit.kind === "weekly_all" ? "Weekly"
      : limit.model ? `Weekly · ${limit.model}`
      : `${limit.group} · ${limit.kind}`,
    percent: limit.percent,
    resetsAt: limit.resets_at ? Date.parse(limit.resets_at) : null,
    length: limit.group === "session" ? 5 * HOUR : 7 * 24 * HOUR,
  }));

  // An older server sends no rows; the two main windows are enough.
  if (windows.length === 0) {
    windows.push(
      {
        label: "Current session",
        percent: body.five_hour?.percent ?? null,
        resetsAt: body.five_hour?.resets_at ? Date.parse(body.five_hour.resets_at) : null,
        length: 5 * HOUR,
      },
      {
        label: "Weekly",
        percent: body.seven_day?.percent ?? null,
        resetsAt: body.seven_day?.resets_at ? Date.parse(body.seven_day.resets_at) : null,
        length: 7 * 24 * HOUR,
      },
    );
  }

  return {
    title: "Claude",
    plan: body.subscription ? body.subscription[0]!.toUpperCase() + body.subscription.slice(1) : null,
    windows,
    note: body.stale ? `stale · ${body.error ?? "old data"}` : undefined,
  };
}
