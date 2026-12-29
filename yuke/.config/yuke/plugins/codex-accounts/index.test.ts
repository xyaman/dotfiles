import { mkdir, readTextFile, stat, writeTextFile } from "yuke:fs";
import { assert, assertEquals, createFrame, createHost, folder, test, waitForSettled } from "yuke:test";
import { activate, files, type Login, load } from "./store.ts";
import { usageText } from "./usage.ts";

/**
 * A fake Codex login of `email`.
 * @param {string} email The email.
 * @param {string} refresh The refresh token.
 * @returns {Login} The login.
 */
function login(email: string, refresh: string): Login {
  const claims = {
    "https://api.openai.com/auth": { chatgpt_account_user_id: `user-${email}__acc-${email}`, chatgpt_plan_type: "plus" },
    "https://api.openai.com/profile": { email },
  };
  const body = btoa(JSON.stringify(claims)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  return { access_token: `e30.${body}.sig`, refresh_token: refresh, expires_at: 1, account_id: `acc-${email}` };
}

/**
 * A scratch yuke data folder with an `auth.json`.
 * @param {Record<string, unknown>} auth The entries.
 * @returns {Promise<string>} The data folder of the plugin.
 */
async function setup(auth: Record<string, unknown>): Promise<string> {
  const dir = folder();
  await mkdir(`${dir}/plugins/codex-accounts`, { recursive: true });
  await writeTextFile(`${dir}/auth.json`, JSON.stringify(auth));
  return `${dir}/plugins/codex-accounts`;
}

/**
 * Wait until `check` gives true, for at most 5 seconds. The lock of a switch runs a program, which the settle does not track.
 * @param {() => Promise<boolean>} check The condition.
 * @returns {Promise<void>}
 */
async function until(check: () => Promise<boolean>): Promise<void> {
  for (let i = 0; i < 100; i++) {
    await waitForSettled();
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("the condition did not hold within 5 seconds");
}

/**
 * The refresh token of the Codex login of `auth.json`.
 * @param {string} path The file.
 * @returns {Promise<string>} The token.
 */
async function liveRefresh(path: string): Promise<string> {
  return JSON.parse(await readTextFile(path))["openai-codex"].refresh_token;
}

test("a switch keeps the rotated refresh token and the other providers", async () => {
  const dataDir = await setup({ "openai-codex": login("a@x.io", "a1"), anthropic: { api_key: "k" } });
  const f = files(dataDir);
  await load(f);

  await writeTextFile(f.auth, JSON.stringify({ "openai-codex": login("b@x.io", "b1"), anthropic: { api_key: "k" } }));
  const state = await load(f);
  assertEquals(state.registry.accounts.length, 2);

  // yuke refreshes b after the last load.
  await writeTextFile(f.auth, JSON.stringify({ "openai-codex": login("b@x.io", "b2"), anthropic: { api_key: "k" } }));
  const a = state.registry.accounts.find((account) => account.email === "a@x.io");
  assert(a);
  await activate(f, a.key);

  const auth = JSON.parse(await readTextFile(f.auth));
  assertEquals(auth.anthropic, { api_key: "k" });
  assertEquals(auth["openai-codex"].refresh_token, "a1");

  const after = await load(f);
  assertEquals(after.registry.accounts.find((account) => account.email === "b@x.io")?.login.refresh_token, "b2");
  assertEquals(after.registry.previous, after.registry.accounts.find((account) => account.email === "b@x.io")?.key);
  assert((await stat(f.registry)).isFile);
});

test("the dialog lists the accounts and Enter switches", async () => {
  const dataDir = await setup({ "openai-codex": login("a@x.io", "a1") });
  const f = files(dataDir);
  await load(f);
  await writeTextFile(f.auth, JSON.stringify({ "openai-codex": login("b@x.io", "b1") }));

  const frame = createFrame({ width: 90, height: 24 });
  const host = await createHost({ frame, plugins: [{ folder: import.meta.dirname!, dataDir }] });
  const tui = frame.surface("t").tui;

  assert(tui.commands.run("codex-accounts:open"));
  await waitForSettled();
  const text = frame.text();
  assert(text.includes("Codex accounts"), text);
  assert(text.includes("● b@x.io"), text);
  assert(text.includes("a@x.io"), text);
  assert(text.includes("+ Add a Codex account"), text);

  frame.key("down");
  frame.key("enter");
  await until(async () => host.notices.some((notice) => notice.text.includes("Codex now uses a@x.io")));
  assertEquals(await liveRefresh(f.auth), "a1");

  await host[Symbol.asyncDispose]();
  frame[Symbol.dispose]();
});

test("the slash argument - switches back", async () => {
  const dataDir = await setup({ "openai-codex": login("a@x.io", "a1") });
  const f = files(dataDir);
  await load(f);
  await writeTextFile(f.auth, JSON.stringify({ "openai-codex": login("b@x.io", "b1") }));

  const frame = createFrame({ width: 90, height: 24 });
  const host = await createHost({ frame, plugins: [{ folder: import.meta.dirname!, dataDir }] });
  const tui = frame.surface("t").tui;

  assert(tui.commands.run("codex-accounts:open", "a@x"));
  await until(async () => (await liveRefresh(f.auth)) === "a1");

  assert(tui.commands.run("codex-accounts:open", "-"));
  await until(async () => (await liveRefresh(f.auth)) === "b1");

  await host[Symbol.asyncDispose]();
  frame[Symbol.dispose]();
});

test("the usage text shows the time left until each reset", () => {
  const now = 1_000_000_000_000;
  const usage = {
    windows: [
      { name: "5h", percent: 12, resetAt: now + (2 * 60 + 14) * 60000 },
      { name: "week", percent: 40, resetAt: now + (3 * 24 + 4) * 3600000 },
    ],
    error: "",
  };
  assertEquals(usageText(usage, now), "5h 12% ↻2h14m · week 40% ↻3d4h");
});
