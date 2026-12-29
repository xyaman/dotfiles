import type { ServerContext } from "yuke:plugins";
import type { Infer, ObjectSchema } from "yuke:tools";
import { loadClaude } from "./claude.ts";
import { loadCodex } from "./codex.ts";
import type { Usage, UsageRequest } from "./usage.ts";

export const optionsSchema = {
  type: "object",
  properties: {
    url: { type: "string", description: "The yuke-claude-bridge base URL. Default: http://127.0.0.1:4123/v1." },
  },
} as const satisfies ObjectSchema;

const CACHE_MS = 5 * 60 * 1000;

/**
 * Loads the plan usage for the dialog. The logins and the bridge are on the machine of the server.
 * @param ctx the plugin context
 */
export function apply(ctx: ServerContext<Infer<typeof optionsSchema>>): undefined {
  const url = ctx.options.url ?? "http://127.0.0.1:4123/v1";
  // The data folder is <data>/plugins/usage.
  const auth = `${ctx.dataDir}/../../auth.json`;
  const cache = new Map<string, { at: number; usage: Usage | undefined }>();

  ctx.setRequestHandler("usage", async (data, context) => {
    const request = data as UsageRequest;
    const hit = cache.get(request.provider);
    if (!request.force && hit && Date.now() - hit.at < CACHE_MS) return hit.usage;

    const usage = await (request.provider === "Claude" ? loadClaude(url, context.signal) : loadCodex(auth, context.signal));
    cache.set(request.provider, { at: Date.now(), usage });
    return usage;
  });

  return undefined;
}
