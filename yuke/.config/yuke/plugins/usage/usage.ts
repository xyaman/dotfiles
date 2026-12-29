/** The plan usage of one provider. */
export type Usage = {
  title: string;
  plan: string | null;
  windows: UsageWindow[];
  note?: string | undefined;
};

/** One rate-limit window. A null percent shows as "—", never 0%. */
export type UsageWindow = {
  label: string;
  percent: number | null;
  /** The reset time, in ms. */
  resetsAt: number | null;
  /** The window length, in ms. */
  length: number;
};

/** The providers, in dialog order. */
export const PROVIDERS = ["Claude", "Codex"] as const;

/** What the terminal part asks of the server part. */
export type UsageRequest = {
  provider: (typeof PROVIDERS)[number];
  /** Skip the cache. */
  force: boolean;
};
