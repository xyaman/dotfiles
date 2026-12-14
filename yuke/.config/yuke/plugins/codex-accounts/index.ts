import type { PluginContext } from "yuke:plugins";
import { Picker, type Tui } from "yuke:tui";
import { type Account, activate, type Files, files, load, PROVIDER, type Registry, saveRegistry, type State } from "./store.ts";
import { usageText } from "./usage.ts";

/** A row of the picker: an account, or the action that adds one. */
type Row = { kind: "account"; account: Account } | { kind: "add" };

const USAGE_MS = 5 * 60 * 1000;
const WATCH_MS = 2000;
const WATCH_LIMIT_MS = 10 * 60 * 1000;

/**
 * The name of an account for people.
 * @param {Account} account The account.
 * @returns {string} The alias, else the email, else the key.
 */
function label(account: Account): string {
  return account.alias || account.email || account.key;
}

/**
 * The accounts that a query names: an exact alias or email first, else a part of either.
 * @param {Account[]} accounts The accounts.
 * @param {string} query The query.
 * @returns {Account[]} The matches.
 */
function find(accounts: Account[], query: string): Account[] {
  const q = query.toLowerCase();
  const exact = accounts.filter((a) => a.alias.toLowerCase() === q || a.email.toLowerCase() === q);
  if (exact.length > 0) return exact;
  return accounts.filter((a) => a.alias.toLowerCase().includes(q) || a.email.toLowerCase().includes(q));
}

/**
 * Adds `/codex-accounts`: store several Codex logins and switch the one that yuke uses.
 * @param {PluginContext} ctx The plugin context.
 */
export function apply(ctx: PluginContext): void {
  const tui = ctx.get("tui");
  if (!tui) return;

  const f: Files = files(ctx.dataDir);
  const usage = new Map<string, { at: number; text: string }>();
  let state: State = { registry: { version: 1, accounts: [], previous: "" }, active: "" };
  let queue: Promise<unknown> = Promise.resolve();

  /**
   * Run file work one at a time, so two syncs never write at once.
   * @template T
   * @param {() => Promise<T>} work The work.
   * @returns {Promise<T>} Its result.
   */
  const serial = <T>(work: () => Promise<T>): Promise<T> => {
    const next = queue.then(work, work);
    queue = next.catch(() => undefined);
    return next;
  };

  /** Show the active account in the status bar. */
  const showStatus = (): void => {
    const account = state.registry.accounts.find((a) => a.key === state.active);
    const name = account ? account.alias || account.email.split("@")[0] || account.key : "no login";
    tui.status.set("active", { text: `codex · ${name}`, side: "right", order: 40, priority: -1, style: "chat.meta" });
    tui.requestFrame();
  };

  /**
   * Store the live login and read the state again.
   * @returns {Promise<State>} The state.
   */
  const refresh = (): Promise<State> =>
    serial(async () => {
      state = await load(f);
      showStatus();
      return state;
    });

  /**
   * Switch yuke to `account` and tell the user.
   * @param {Account} account The account.
   * @returns {Promise<void>}
   */
  const switchTo = async (account: Account): Promise<void> => {
    if (account.key === state.active) {
      ctx.notify("info", `Codex already uses ${label(account)}.`);
      return;
    }

    await serial(() => activate(f, account.key));
    await refresh();

    const handoff = tui.commands.list().some((command) => command.slash === "handoff");
    const hint = handoff ? " For a long session, /handoff starts a fresh one." : "";
    ctx.notify(
      "info",
      `Codex now uses ${label(account)}. The prompt cache is per account, so each open Codex session sends its whole context again at its next request.${hint}`,
    );
  };

  /**
   * Log in another account with the built-in `/login`, then store it once `auth.json` holds it.
   * @returns {Promise<void>}
   */
  const add = async (): Promise<void> => {
    const before = (await refresh()).active;
    const login = tui.commands.list().find((command) => command.slash === "login");

    if (!login || !tui.commands.run(login.name, PROVIDER)) {
      ctx.notify("warn", `Run /login ${PROVIDER} to add an account; this plugin stores it when the login ends.`);
    } else {
      ctx.notify("info", "Open the login page in a private window, or the browser approves the account it is signed in to.");
    }

    const started = tui.now();
    const watch = (): void => {
      void refresh().then((next) => {
        if (next.active && next.active !== before) {
          const account = next.registry.accounts.find((a) => a.key === next.active);
          if (account) ctx.notify("info", `Stored ${label(account)}; Codex uses it now.`);
          return;
        }
        if (tui.now() - started < WATCH_LIMIT_MS) tui.addTimer(WATCH_MS, watch);
      });
    };
    tui.addTimer(WATCH_MS, watch);
  };

  /**
   * Ask for a new alias of `account`.
   * @param {Account} account The account.
   * @returns {Promise<void>}
   */
  const rename = async (account: Account): Promise<void> => {
    const alias = await tui.prompt({ title: `Name ${account.email || account.key}`, text: account.alias, placeholder: "work, personal…" });
    if (alias === undefined) return;

    await edit((registry) => {
      const stored = registry.accounts.find((a) => a.key === account.key);
      if (stored) stored.alias = alias.trim();
    });
  };

  /**
   * Forget `account` after a confirmation. yuke keeps using an active account until another switch or `/logout`.
   * @param {Account} account The account.
   * @returns {Promise<void>}
   */
  const remove = async (account: Account): Promise<void> => {
    const active = account.key === state.active;
    const ok = await tui.confirm({
      title: `Forget ${label(account)}?`,
      text: active ? "yuke keeps this login until you switch or run /logout." : "Its login is deleted from this plugin.",
    });
    if (!ok) return;

    await edit((registry) => {
      registry.accounts = registry.accounts.filter((a) => a.key !== account.key);
      if (registry.previous === account.key) registry.previous = "";
    });
  };

  /**
   * Change the registry and save it.
   * @param {(registry: Registry) => void} change The change.
   * @returns {Promise<void>}
   */
  const edit = (change: (registry: Registry) => void): Promise<void> =>
    serial(async () => {
      state = await load(f);
      change(state.registry);
      await saveRegistry(f, state.registry);
      showStatus();
    });

  ctx.addListener("catalog.changed", () => void refresh());
  ctx.addListener("session.update", (data) => {
    if (data.update.kind === "state") void refresh();
  });
  void refresh().catch((error: unknown) => ctx.notify("warn", `codex-accounts: ${String(error)}`));

  tui.commands.add({
    name: "open",
    slash: "codex-accounts",
    argumentHint: "[account | -]",
    description: "Switch the Codex account of yuke",
    run: async (args) => {
      const query = typeof args === "string" ? args.trim() : "";
      const current = await refresh();

      if (!query) {
        openDialog(tui, ctx, current, { switchTo, add, rename, remove, refresh, usage });
        return;
      }

      const key = query === "-" ? current.registry.previous : "";
      const matches = key ? current.registry.accounts.filter((a) => a.key === key) : find(current.registry.accounts, query);
      if (matches.length === 1 && matches[0]) {
        await switchTo(matches[0]);
        return;
      }

      if (query === "-") ctx.notify("warn", "No previous Codex account.");
      else if (matches.length === 0) ctx.notify("warn", `No Codex account matches "${query}".`);
      else openDialog(tui, ctx, current, { switchTo, add, rename, remove, refresh, usage });
    },
  });
}

/** The actions that the dialog calls. */
type Actions = {
  switchTo: (account: Account) => Promise<void>;
  add: () => Promise<void>;
  rename: (account: Account) => Promise<void>;
  remove: (account: Account) => Promise<void>;
  refresh: () => Promise<State>;
  usage: Map<string, { at: number; text: string }>;
};

/**
 * Open the account picker: Enter switches, and the footer keys add, rename, and forget accounts.
 * @param {Tui} tui The TUI.
 * @param {PluginContext} ctx The plugin context.
 * @param {State} first The state to show first.
 * @param {Actions} actions The actions.
 */
function openDialog(tui: Tui, ctx: PluginContext, first: State, actions: Actions): void {
  let state = first;

  /**
   * The rows of the picker: the active account first.
   * @returns {Row[]} The rows.
   */
  const rows = (): Row[] => {
    const accounts = [...state.registry.accounts].sort((a, b) => Number(b.key === state.active) - Number(a.key === state.active));
    return [...accounts.map((account): Row => ({ kind: "account", account })), { kind: "add" }];
  };

  const picker: Picker<Row> = new Picker<Row>({
    items: rows(),
    id: (row) => (row.kind === "add" ? "+add" : row.account.key),
    label: (row) => {
      if (row.kind === "add") return "+ Add a Codex account";
      const mark = row.account.key === state.active ? "● " : "  ";
      return row.account.alias ? `${mark}${row.account.alias} · ${row.account.email}` : `${mark}${row.account.email || row.account.key}`;
    },
    detail: (row) => {
      if (row.kind === "add") return "log in with /login";
      const parts = [row.account.plan, actions.usage.get(row.account.key)?.text ?? ""];
      if (row.account.key === state.active) parts.push("active");
      return parts.filter(Boolean).join(" · ");
    },
    onChoose: (row) => {
      dialog.close();
      const work = row.kind === "add" ? actions.add() : actions.switchTo(row.account);
      work.catch((error: unknown) => ctx.notify("error", `codex-accounts: ${error instanceof Error ? error.message : String(error)}`));
    },
    onCancel: () => dialog.close(),
  });

  /** Read the state again and show it. */
  const reload = async (): Promise<void> => {
    state = await actions.refresh();
    picker.setItems(rows());
    tui.requestFrame();
  };

  /**
   * Run an action on the selected account, then show the new state.
   * @param {(account: Account) => Promise<void>} action The action.
   */
  const onSelected = (action: (account: Account) => Promise<void>): void => {
    const row = picker.selectedItem;
    if (row?.kind !== "account") return;
    action(row.account)
      .then(reload)
      .catch((error: unknown) => ctx.notify("error", `codex-accounts: ${error instanceof Error ? error.message : String(error)}`));
  };

  const accountSelected = (): boolean => picker.selectedItem?.kind === "account";

  const dialog = tui.dialog({
    title: "Codex accounts",
    body: picker,
    rows: Math.max(8, Math.min(16, state.registry.accounts.length + 7)),
    keys: [
      { key: "enter", label: "switch", run: () => picker.choose() },
      { key: "ctrl+r", label: "rename", when: accountSelected, run: () => onSelected(actions.rename) },
      { key: "ctrl+x", label: "forget", when: accountSelected, run: () => onSelected(actions.remove) },
      { key: "esc", label: "close", run: () => dialog.close() },
    ],
  });

  for (const account of state.registry.accounts) {
    const hit = actions.usage.get(account.key);
    if (hit && Date.now() - hit.at < USAGE_MS) continue;

    usageText(account, dialog.signal).then(
      (text) => {
        actions.usage.set(account.key, { at: Date.now(), text });
        picker.setItems(rows());
        tui.requestFrame();
      },
      () => undefined,
    );
  }
}
