import { writeTextFile } from "yuke:fs";
import { assert, assertEquals, createFrame, createHost, folder, test, waitForSettled } from "yuke:test";

const HOUR = 3600 * 1000;

/**
 * Replaces `fetch` with canned answers by URL.
 * @param answers the body for each URL, or an Error to reject with
 * @returns the URLs asked, and the restore
 */
function mockFetch(answers: Record<string, unknown>): { urls: string[]; restore: () => void } {
  const original = globalThis.fetch;
  const urls: string[] = [];
  globalThis.fetch = async (input) => {
    const url = String(input);
    urls.push(url);
    const answer = answers[url];
    if (answer instanceof Error) throw answer;
    return Response.json(answer);
  };
  return { urls, restore: () => (globalThis.fetch = original) };
}

/**
 * Opens the dialog and gives the screen after the loads.
 * @param dir the scratch folder; its auth.json is yuke's
 */
async function openDialog(dir: string): Promise<{ text: () => string; key: (k: string) => void; reopen: () => Promise<void>; close: () => Promise<void> }> {
  const frame = createFrame({ width: 70, height: 30 });
  const host = await createHost({ frame, plugins: [{ folder: import.meta.dirname!, dataDir: `${dir}/plugins/usage` }] });
  assert(frame.surface("t").tui.commands.run("usage:usage"));
  await waitForSettled();
  return {
    text: () => frame.text(),
    key: (k) => frame.key(k),
    reopen: async () => {
      assert(frame.surface("t").tui.commands.run("usage:usage"));
      await waitForSettled();
    },
    close: async () => {
      await host[Symbol.asyncDispose]();
      frame[Symbol.dispose]();
    },
  };
}

const now = Date.now();

const claude = {
  available: true,
  subscription: "max",
  five_hour: { percent: 24.5, resets_at: new Date(now + 2 * HOUR).toISOString() },
  seven_day: { percent: 48, resets_at: new Date(now + 50 * HOUR).toISOString() },
  limits: [
    { kind: "session", group: "session", model: null, percent: 24.5, resets_at: new Date(now + 2 * HOUR).toISOString() },
    { kind: "weekly_all", group: "weekly", model: null, percent: 92, resets_at: new Date(now + 50 * HOUR).toISOString() },
    { kind: "weekly_scoped", group: "weekly", model: "Fable", percent: 0, resets_at: null },
  ],
  stale: false,
  error: null,
};

const codex = {
  plan_type: "plus",
  rate_limit: {
    primary_window: { used_percent: 74, limit_window_seconds: 18000, reset_at: Math.round((now + HOUR) / 1000) },
    secondary_window: { used_percent: 29, limit_window_seconds: 604800, reset_at: Math.round((now + 90 * HOUR) / 1000) },
  },
  additional_rate_limits: null,
  rate_limit_reset_credits: { available_count: 2 },
  credits: { has_credits: true, unlimited: false, balance: "123.4560000000" },
};

test("shows Claude and Codex", async () => {
  const dir = folder();
  await writeTextFile(`${dir}/auth.json`, JSON.stringify({
    "openai-codex": { access_token: "t", account_id: "a", expires_at: now + 24 * HOUR },
  }));
  const fetches = mockFetch({
    "http://127.0.0.1:4123/v1/usage": claude,
    "https://chatgpt.com/backend-api/wham/usage": codex,
  });

  const dialog = await openDialog(dir);
  try {
    const screen = dialog.text();
    assert(screen.includes("Claude · Max"), screen);
    assert(screen.includes("Weekly · Fable"), screen);
    assert(screen.includes("92% used"), screen);
    assert(screen.includes("Codex · Plus"), screen);
    assert(screen.includes("2 free resets available"), screen);
    assert(screen.includes("123.46 credits remaining"), screen);
    assert(screen.includes("74% used"), screen);
    assert(/Resets in 1h 59m|Resets in 2h 0m/.test(screen), screen);

    // The cache answers a second open within 5 minutes.
    dialog.key("esc");
    await dialog.reopen();
    assert(dialog.text().includes("Codex · Plus"));
    assertEquals(fetches.urls.length, 2);
  } finally {
    fetches.restore();
    await dialog.close();
  }
});

test("leaves out a provider without a login", async () => {
  const fetches = mockFetch({ "http://127.0.0.1:4123/v1/usage": new TypeError("fetch failed") });

  const dialog = await openDialog(folder());
  try {
    const screen = dialog.text();
    assert(screen.includes("No usage to show"), screen);
    assert(!screen.includes("Codex ·"), screen);
  } finally {
    fetches.restore();
    await dialog.close();
  }
});

test("shows an expired Codex login as an error", async () => {
  const dir = folder();
  await writeTextFile(`${dir}/auth.json`, JSON.stringify({
    "openai-codex": { access_token: "t", account_id: "a", expires_at: now - 1000 },
  }));
  const fetches = mockFetch({ "http://127.0.0.1:4123/v1/usage": new TypeError("fetch failed") });

  const dialog = await openDialog(dir);
  try {
    const screen = dialog.text();
    assert(screen.includes("the login expired"), screen);
    assertEquals(fetches.urls, ["http://127.0.0.1:4123/v1/usage"]);
  } finally {
    fetches.restore();
    await dialog.close();
  }
});
