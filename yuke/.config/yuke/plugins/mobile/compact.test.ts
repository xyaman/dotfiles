import { ChatDocument } from "yuke:chat";
import type { SessionUpdate } from "yuke:protocol";
import { assert, assertEquals, test } from "yuke:test";
import { Transcript } from "yuke:transcript";
import type { TextDocument } from "yuke:tui";
import { CompactPresentation } from "./compact.ts";

/**
 * @param {TextDocument} document The projected chat.
 * @returns {string[]} Its visible nonempty rows at phone width.
 */
function visible(document: TextDocument): string[] {
  return document.items
    .flatMap((item) =>
      item.sections.flatMap((section) => {
        if (section.render === undefined) return section.text ? [section.text] : [];
        return section.render(80).map((row) => row.segments.map((segment) => segment.text).join(""));
      }),
    )
    .filter((line) => line !== "");
}

for (const name of ["", "ex", "exec", "partial_name_with_arguments"]) {
  test(`a preparing call named ${JSON.stringify(name)} stays a generic tool until committed`, () => {
    const transcript = new Transcript();
    const presentation = new CompactPresentation(
      {
        id: "stream",
        folds: undefined,
        signal: new AbortController().signal,
        requestUpdate() {},
        images: { revision: 0, image: () => undefined, rows: () => 0 },
      },
      { compact: () => true, generation: () => 0 },
    );
    const updates: SessionUpdate[] = [
      { kind: "draftStarted", draftId: "draft" },
      {
        kind: "model",
        draftId: "draft",
        event: { kind: "blockStarted", blockId: 0, content: { kind: "toolCall", name } },
      },
    ];
    for (const update of updates) transcript.apply({ kind: "update", update });
    assertEquals(visible(presentation.project(transcript)), ["│ tool × 1"]);

    for (const text of ['{"command":"', "do not show these streamed arguments", '"}']) {
      transcript.apply({
        kind: "update",
        update: { kind: "model", draftId: "draft", event: { kind: "toolInputDelta", blockId: 0, text } },
      });
      assertEquals(visible(presentation.project(transcript)), ["│ tool × 1"]);
    }

    const call = { callId: "call", name: "exec", arguments: '{"command":"do not show these streamed arguments"}' };
    transcript.apply({
      kind: "update",
      update: { kind: "model", draftId: "draft", event: { kind: "blockStopped", blockId: 0, call } },
    });
    assertEquals(visible(presentation.project(transcript)), ["│ tool × 1"]);

    transcript.apply({
      kind: "update",
      update: { kind: "commit", seq: 1, consumed: [], commit: { blocks: [{ kind: "toolCall", ...call }] } },
    });
    transcript.apply({
      kind: "update",
      update: { kind: "draftCommitted", draftId: "draft", eventNumber: 1, blocks: [0] },
    });
    assertEquals(visible(presentation.project(transcript)), ["│ exec × 1 · waiting"]);

    transcript.apply({
      kind: "update",
      update: { kind: "toolStarted", startedAt: 0, position: { eventNumber: 1, blockIndex: 0 }, call },
    });
    assertEquals(visible(presentation.project(transcript)), ["│ exec × 1 · running"]);
    assert(visible(new ChatDocument("desktop").project(transcript)).join("\n").includes("exec"));
  });
}

test("known and unknown calls all use name × count", () => {
  const transcript = new Transcript();
  transcript.apply({
    kind: "update",
    update: {
      kind: "commit",
      seq: 1,
      consumed: [],
      commit: {
        blocks: [
          { kind: "toolCall", callId: "a", name: "read", arguments: "{}" },
          { kind: "toolCall", callId: "b", name: "read", arguments: "{}" },
          { kind: "toolCall", callId: "c", name: "custom", arguments: "{}" },
        ],
      },
    },
  });
  const presentation = new CompactPresentation(
    {
      id: "counts",
      folds: undefined,
      signal: new AbortController().signal,
      requestUpdate() {},
      images: { revision: 0, image: () => undefined, rows: () => 0 },
    },
    { compact: () => true, generation: () => 0 },
  );
  assertEquals(visible(presentation.project(transcript)), ["│ read × 2 · custom × 1 · waiting"]);
});
