import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Asset, DesignBundle, RunRequest } from "../src/pipeline/schema.js";
import { createRun, readRun, transition } from "../src/pipeline/records.js";

vi.mock("node:fs", async importOriginal => {
  const fs = await importOriginal<typeof import("node:fs")>();
  return { ...fs, writeFileSync: vi.fn(fs.writeFileSync) };
});

let root: string;
beforeEach(() => { root = mkdtempSync(join(process.cwd(), ".pipeline-test-")); });
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

const html = {
  id: "listing", kind: "html", sourcePath: "screens/list/index.html", localPath: "design/screen.html",
  mimeType: "text/html", sizeBytes: 128, sha256: "a".repeat(64), usage: "listing", required: true,
  status: "downloaded", terms: { localUse: "verified", redistribution: "unknown" },
};
const summary = { downloadedAssets: 1, missingAssets: 0, changedFiles: ["src/App.tsx"] };

it("matches the downloaded HTML to the source and local paths", () => {
  const bundle = {
    schemaVersion: 1, provider: "stitch", projectId: "123", screenId: "node-" + "b".repeat(64),
    sourceHtmlPath: html.sourcePath, htmlPath: html.localPath, assets: [html], constraints: [],
  };
  expect(DesignBundle.parse(bundle)).toEqual(bundle);
  expect(DesignBundle.safeParse({ ...bundle, htmlPath: "wrong.html" }).success).toBe(false);
});

it.each(["sourcePath", "localPath", "mimeType", "sha256", "sizeBytes", "terms"])("requires %s", field => {
  expect(Asset.safeParse({ ...html, [field]: undefined }).success).toBe(false);
});
it.each([{ sha256: "z".repeat(64) }, { sizeBytes: -1 }, { sizeBytes: 1.5 }, { sizeBytes: 0 },
  { mimeType: "image/jpeg" }, { localPath: "../outside" }, { sourcePath: "C:\\secret" }])("rejects invalid asset %j", fields => {
  expect(Asset.safeParse({ ...html, ...fields }).success).toBe(false);
});
it("requires dimensions only for downloaded images", () => {
  const photo = { ...html, kind: "image", mimeType: "image/jpeg" };
  expect(Asset.safeParse(photo).success).toBe(false);
  expect(Asset.safeParse({ ...photo, width: 320, height: 200 }).success).toBe(true);
  expect(Asset.safeParse({ ...photo, status: "unavailable", localPath: undefined }).success).toBe(true);
});

it("replays both confirmations and records requested and reported models separately", () => {
  const { runId } = createRun(root, { mode: "generate", requestedModel: "gpt-6.3-astra" });
  const states = ["created", "awaiting-confirmation", "fetching", "verifying", "prepared",
    "awaiting-confirmation", "implementing", "validating"] as const;
  for (const [index, phase] of states.entries()) {
    if (index) transition(root, runId, states[index - 1], { status: phase });
  }
  transition(root, runId, "validating", { status: "completed", ...summary,
    actualModel: "gpt-6.3-astra-1", usage: { inputTokens: 10 } });
  const record = readRun(root, runId);
  expect(record.events.map(e => e.phase)).toEqual(states);
  expect(record.result).toMatchObject({ status: "completed", requestedModel: "gpt-6.3-astra",
    actualModel: "gpt-6.3-astra-1", usage: { inputTokens: 10 } });
  expect(() => transition(root, runId, "validating", { status: "completed", ...summary })).toThrow();
});

it("rejects skipped approval, duplicate starts and stale lock acquisition", () => {
  const { runId } = createRun(root, { mode: "generate" });
  expect(() => transition(root, runId, "created", { status: "fetching" })).toThrow();
  transition(root, runId, "created", { status: "awaiting-confirmation" });
  expect(() => transition(root, runId, "created", { status: "awaiting-confirmation" })).toThrow();
  writeFileSync(join(root, runId, ".transition.lock"), "");
  expect(() => transition(root, runId, "awaiting-confirmation", { status: "fetching" })).toThrow();
  expect(readRun(root, runId).events).toHaveLength(1);
});

it("records only a failure belonging to the active phase", () => {
  const { runId } = createRun(root, { mode: "reuse" });
  transition(root, runId, "created", { status: "fetching" });
  const failed = { ...summary, status: "failed", error: { phase: "fetching", code: "AUTH" } } as const;
  expect(() => transition(root, runId, "fetching", { ...failed, error: { phase: "prepared", code: "AUTH" } })).toThrow();
  transition(root, runId, "fetching", failed);
  expect(readRun(root, runId).result).toMatchObject(failed);
});

it.each(["../run", "..\\run", "/tmp/run", "C:\\tmp", "bad"])("rejects run id %s", id => {
  expect(() => readRun(root, id)).toThrow("INVALID_RUN_RECORD");
});

it("rejects secrets and raw diagnostics without echoing or persisting them", () => {
  const req = createRun(root, { mode: "reuse" });
  const file = join(root, req.runId, "request.json");
  for (const value of ["sk-test-value", "https://example.org/?signature=x", "A".repeat(80), "raw\nlog"]) {
    expect(RunRequest.safeParse({ ...req, requestedModel: value }).success).toBe(false);
    const change = { ...summary, status: "cancelled" as const, stderr: value };
    expect(() => transition(root, req.runId, "created", change)).toThrow(/^INVALID_RUN_RECORD$/);
    expect(readFileSync(file, "utf8")).not.toContain(value);
  }
  expect(readRun(root, req.runId).events).toEqual([]);
});

it("preserves corrupt progress and refuses further writes", () => {
  const { runId } = createRun(root, { mode: "reuse" });
  const file = join(root, runId, "progress.jsonl");
  transition(root, runId, "created", { status: "fetching" });
  appendFileSync(file, '{"status":');
  const before = readFileSync(file);
  expect(() => transition(root, runId, "fetching", { status: "verifying" })).toThrow();
  expect(readFileSync(file)).toEqual(before);
});

it("blocks replay even if progress is rolled back after implementation starts", () => {
  const { runId } = createRun(root, { mode: "reuse" });
  const file = join(root, runId, "progress.jsonl");
  transition(root, runId, "created", { status: "fetching" });
  transition(root, runId, "fetching", { status: "verifying" });
  transition(root, runId, "verifying", { status: "prepared" });
  transition(root, runId, "prepared", { status: "awaiting-confirmation" });
  const before = readFileSync(file);
  transition(root, runId, "awaiting-confirmation", { status: "implementing" });
  writeFileSync(file, before);
  expect(() => transition(root, runId, "awaiting-confirmation", { status: "implementing" })).toThrow();
});

it("fails closed after an incomplete result write", () => {
  const { runId } = createRun(root, { mode: "reuse" });
  vi.mocked(writeFileSync).mockImplementationOnce(() => { throw new Error("ENOSPC"); });
  const stop = () => transition(root, runId, "created", { ...summary, status: "interrupted" });
  expect(stop).toThrow("ENOSPC");
  expect(stop).toThrow("INVALID_RUN_RECORD");
  expect(readFileSync(join(root, runId, "progress.jsonl"), "utf8")).toBe("");
});

it("does not overwrite existing records", () => {
  const { runId } = createRun(root, { mode: "reuse" });
  const file = join(root, runId, "result.json");
  writeFileSync(file, "original");
  expect(() => transition(root, runId, "created", { ...summary, status: "interrupted" })).toThrow();
  expect(readFileSync(file, "utf8")).toBe("original");
});
