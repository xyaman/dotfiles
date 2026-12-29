import { assertEquals, test } from "yuke:test";
import { ownerChange } from "./rex.ts";

test("Rex ownership events select only this block", () => {
  const line = JSON.stringify({
    type: "session_event",
    payload: {
      session_id: "session:one",
      event: {
        type: "block_owner_changed",
        payload: { block_id: "block:one", owner: "client:phone", previous: "client:desktop", reason: "take" },
      },
    },
  });
  assertEquals(ownerChange(line, "block:one"), "client:phone");
  assertEquals(ownerChange(line, "block:other"), undefined);
});

test("Rex can release a block with an absent or null owner", () => {
  for (const owner of [undefined, null]) {
    const line = JSON.stringify({
      type: "session_event",
      payload: {
        event: { type: "block_owner_changed", payload: { block_id: "block:one", owner, reason: "disconnect" } },
      },
    });
    assertEquals(ownerChange(line, "block:one"), null);
  }
});

test("Rex resize callers and unrelated events do not select a device", () => {
  const line = JSON.stringify({
    type: "session_event",
    payload: {
      event: {
        type: "block_event",
        payload: { block_id: "block:one", name: "size_changed", payload: { owner: "client:phone" } },
      },
    },
  });
  assertEquals(ownerChange(line, "block:one"), undefined);
  assertEquals(ownerChange('{"type":"client_connected"}', "block:one"), undefined);
  assertEquals(ownerChange("", "block:one"), undefined);
});
