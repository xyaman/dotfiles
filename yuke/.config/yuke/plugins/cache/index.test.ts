import { assertEquals, test } from "yuke:test";
import { cacheText } from "./index.ts";

test("the cache hit is the share of the prompt read from the cache, rounded down", () => {
  assertEquals(cacheText({ input: 10_000, cacheRead: 8_700 }), "cache hit 87%");
  assertEquals(cacheText({ input: 5_000, cacheRead: 0 }), "cache hit 0%");
  assertEquals(cacheText({ input: 397_905, cacheRead: 397_169 }), "cache hit 99%");
});

test("an unknown cache hit shows --%", () => {
  assertEquals(cacheText(undefined), "cache hit --%");
  assertEquals(cacheText({ input: 5_000 }), "cache hit --%");
  assertEquals(cacheText({ cacheRead: 100 }), "cache hit --%");
  assertEquals(cacheText({ input: 0, cacheRead: 0 }), "cache hit --%");
});
