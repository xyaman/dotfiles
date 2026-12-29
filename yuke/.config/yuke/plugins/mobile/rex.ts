interface RexEvent {
  readonly type?: string;
  readonly payload?: {
    readonly event?: {
      readonly type?: string;
      readonly payload?: { readonly block_id?: string; readonly owner?: string | null };
    };
  };
}

/**
 * @param {string} line One line of `rex events --json`.
 * @param {string} block The block of yuke.
 * @returns {string | null | undefined} Its new owner, null when released, or undefined for another event.
 */
export function ownerChange(line: string, block: string): string | null | undefined {
  if (!line.includes("block_owner_changed")) return undefined;
  const event = JSON.parse(line) as RexEvent;
  const inner = event.payload?.event;
  if (event.type !== "session_event" || inner?.type !== "block_owner_changed" || inner.payload?.block_id !== block) {
    return undefined;
  }
  return inner.payload.owner ?? null;
}
