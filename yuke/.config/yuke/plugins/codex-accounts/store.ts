import { FileSystemError, mkdir, readTextFile, writeTextFile } from "yuke:fs";
import { Command } from "yuke:process";

/** The provider whose login this plugin switches. */
export const PROVIDER = "openai-codex";

/** The `openai-codex` entry of yuke's `auth.json`. */
export type Login = {
  access_token: string;
  refresh_token: string;
  expires_at: number;
  account_id?: string;
};

/** One stored Codex account. */
export type Account = {
  /** The ChatGPT user and workspace, from the access token. */
  key: string;
  alias: string;
  email: string;
  plan: string;
  login: Login;
};

/** The content of `accounts.json`. */
export type Registry = {
  version: 1;
  accounts: Account[];
  /** The key of the account that was active before the last switch, or empty. */
  previous: string;
};

/** The files of the plugin and of yuke. */
export type Files = {
  /** yuke's `auth.json`. */
  auth: string;
  /** yuke's `auth.lock`. */
  lock: string;
  /** The `accounts.json` of the plugin. */
  registry: string;
  /** The data folder of the plugin. */
  folder: string;
};

/** Perl takes the flock(2) lock that yuke takes on `auth.lock`, says so, and holds it until it is stopped. */
const HOLDER = `
use Fcntl qw(:DEFAULT :flock);
sysopen(my $f, $ARGV[0], O_WRONLY | O_CREAT, 0600) or die "open $ARGV[0]: $!\\n";
flock($f, LOCK_EX) or die "lock $ARGV[0]: $!\\n";
$| = 1;
print "locked\\n";
sleep 30;
`;

/**
 * The files for the data folder of the plugin, which is `plugins/<name>/` in yuke's data folder.
 * @param {string} dataDir The data folder of the plugin.
 * @returns {Files} The files.
 */
export function files(dataDir: string): Files {
  const yuke = dataDir.replace(/\/plugins\/[^/]+\/?$/, "");
  return { auth: `${yuke}/auth.json`, lock: `${yuke}/auth.lock`, registry: `${dataDir}/accounts.json`, folder: dataDir };
}

/**
 * The JSON of a file, or `fallback` when the file is missing.
 * @template T
 * @param {string} path The file.
 * @param {T} fallback The value of a missing file.
 * @returns {Promise<T>} The value.
 */
async function readJson<T>(path: string, fallback: T): Promise<T> {
  try {
    return JSON.parse(await readTextFile(path)) as T;
  } catch (error) {
    if (error instanceof FileSystemError && error.code === "ENOENT") return fallback;
    throw error;
  }
}

/**
 * Replace a file with the JSON of `value` in one rename, readable only by the user.
 * @param {string} path The file.
 * @param {unknown} value The value.
 * @returns {Promise<void>}
 */
async function writeJson(path: string, value: unknown): Promise<void> {
  await writeTextFile(path, `${JSON.stringify(value, null, 2)}\n`, { atomic: true, mode: 0o600 });
}

/**
 * The claims of a JWT, or an empty object.
 * @param {string} token The token.
 * @returns {Record<string, unknown>} The claims.
 */
export function claims(token: string): Record<string, unknown> {
  const part = token.split(".")[1];
  if (!part) return {};

  try {
    const binary = atob(part.replace(/-/g, "+").replace(/_/g, "/"));
    const value: unknown = JSON.parse(new TextDecoder().decode(Uint8Array.from(binary, (c) => c.charCodeAt(0))));
    return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/**
 * A string field of a claim object, or an empty string.
 * @param {unknown} value The object.
 * @param {string} name The field.
 * @returns {string} The text.
 */
function field(value: unknown, name: string): string {
  if (typeof value !== "object" || value === null) return "";
  const v = (value as Record<string, unknown>)[name];
  return typeof v === "string" ? v : "";
}

/**
 * Who a login belongs to: the user and the workspace, the email, and the plan.
 * @param {Login} login The login.
 * @returns {{ key: string, email: string, plan: string }} The identity.
 */
export function identify(login: Login): { key: string; email: string; plan: string } {
  const all = claims(login.access_token);
  const auth = all["https://api.openai.com/auth"];

  const user = field(auth, "chatgpt_account_user_id") || field(all, "sub");
  const account = login.account_id ?? field(auth, "chatgpt_account_id");

  return {
    key: user.includes(account) ? user : `${user}:${account}`,
    email: field(all["https://api.openai.com/profile"], "email"),
    plan: field(auth, "chatgpt_plan_type"),
  };
}

/**
 * The Codex login of `auth.json`, if it holds one.
 * @param {Record<string, unknown>} auth The entries of `auth.json`.
 * @returns {Login | undefined} The login.
 */
function liveLogin(auth: Record<string, unknown>): Login | undefined {
  const entry = auth[PROVIDER];
  return typeof entry === "object" && entry !== null && typeof (entry as Login).refresh_token === "string"
    ? (entry as Login)
    : undefined;
}

/** What the plugin reads from disk. */
export type State = {
  registry: Registry;
  /** The key of the account that yuke uses now, or empty. */
  active: string;
};

/**
 * Copy the live login of `auth.json` into the registry. yuke rotates the refresh token at each refresh, so the live
 * copy is the newest. A login that the registry lacks becomes a new account.
 * @param {Registry} registry The registry, changed in place.
 * @param {Record<string, unknown>} auth The entries of `auth.json`.
 * @returns {{ active: string, changed: boolean }} The active key, and whether the registry changed.
 */
export function sync(registry: Registry, auth: Record<string, unknown>): { active: string; changed: boolean } {
  const login = liveLogin(auth);
  if (!login) return { active: "", changed: false };

  const who = identify(login);
  const known = registry.accounts.find((account) => account.key === who.key);

  if (!known) {
    registry.accounts.push({ key: who.key, alias: "", email: who.email, plan: who.plan, login });
    return { active: who.key, changed: true };
  }

  if (JSON.stringify(known.login) === JSON.stringify(login) && known.email === who.email && known.plan === who.plan) {
    return { active: who.key, changed: false };
  }

  known.login = login;
  known.email = who.email;
  known.plan = who.plan;
  return { active: who.key, changed: true };
}

/**
 * Read both files, store the live login, and save the registry when it changed.
 * @param {Files} f The files.
 * @returns {Promise<State>} The state.
 */
export async function load(f: Files): Promise<State> {
  const registry = await readJson<Registry>(f.registry, { version: 1, accounts: [], previous: "" });
  const auth = await readJson<Record<string, unknown>>(f.auth, {});
  const result = sync(registry, auth);
  if (result.changed) await saveRegistry(f, registry);
  return { registry, active: result.active };
}

/**
 * Save the registry.
 * @param {Files} f The files.
 * @param {Registry} registry The registry.
 * @returns {Promise<void>}
 */
export async function saveRegistry(f: Files, registry: Registry): Promise<void> {
  await mkdir(f.folder, { recursive: true, mode: 0o700 });
  await writeJson(f.registry, registry);
}

/**
 * Run `work` while holding yuke's lock of `auth.json`, so a refresh in yuke never races a switch.
 * @template T
 * @param {Files} f The files.
 * @param {() => Promise<T>} work The work under the lock.
 * @returns {Promise<T>} The result of `work`.
 */
async function withLock<T>(f: Files, work: () => Promise<T>): Promise<T> {
  const child = new Command("perl", { args: ["-e", HOLDER, f.lock], cwd: f.folder }).spawn();
  const reader = child.stdout.getReader();
  const decoder = new TextDecoder();

  try {
    let text = "";
    while (!text.includes("locked\n")) {
      const chunk = await reader.read();
      if (chunk.done) {
        const errors = await new Response(child.stderr).text();
        throw new Error(`could not lock ${f.lock}: ${errors.trim() || "perl ended"}`);
      }
      text += decoder.decode(chunk.value, { stream: true });
    }

    return await work();
  } finally {
    await reader.cancel();
    try {
      child.kill();
    } catch {
      // The holder ended already.
    }
    await child.status;
  }
}

/**
 * Make `key` the Codex login of yuke. Under yuke's lock it stores the live login first, so its newest refresh token
 * stays, then replaces only the `openai-codex` entry of `auth.json`.
 * @param {Files} f The files.
 * @param {string} key The account to activate.
 * @returns {Promise<Account>} The account.
 */
export async function activate(f: Files, key: string): Promise<Account> {
  await mkdir(f.folder, { recursive: true, mode: 0o700 });

  return withLock(f, async () => {
    const registry = await readJson<Registry>(f.registry, { version: 1, accounts: [], previous: "" });
    const auth = await readJson<Record<string, unknown>>(f.auth, {});
    const current = sync(registry, auth).active;

    const account = registry.accounts.find((a) => a.key === key);
    if (!account) throw new Error("the account is no longer stored");

    if (current && current !== key) registry.previous = current;
    auth[PROVIDER] = account.login;

    await writeJson(f.auth, auth);
    await saveRegistry(f, registry);
    return account;
  });
}
