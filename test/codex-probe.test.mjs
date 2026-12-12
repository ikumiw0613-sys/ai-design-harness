import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { test } from "vitest";
import { readEvents } from "../scripts/codex-probe.mjs";

test("JSONL is decoded across UTF-8 and line boundaries and keeps the last completed message", async () => {
  const messages = [
    { type: "item.completed", item: { type: "agent_message", text: "最初" } },
    { type: "item.completed", item: { type: "agent_message", text: "最後の回答" } },
    { type: "turn.completed" },
  ];
  const bytes = Buffer.from(messages.map((value) => JSON.stringify(value)).join("\r\n"), "utf8");
  const chunks = Array.from(bytes, (byte) => Buffer.from([byte]));
  const result = await readEvents(Readable.from(chunks));
  assert.deepEqual(result, { answer: "最後の回答", completed: true, failed: false });
});

test("JSONL records failed turns and rejects malformed events without exposing their content", async () => {
  const failed = await readEvents(Readable.from([Buffer.from('{"type":"turn.failed"}\n')]));
  assert.equal(failed.failed, true);
  assert.equal(failed.completed, false);
  await assert.rejects(readEvents(Readable.from([Buffer.from('not json secret\n')])), { message: "INVALID_JSONL" });
});
