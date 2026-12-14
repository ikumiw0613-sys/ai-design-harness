import { randomUUID } from "node:crypto";
import { appendFileSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Asset, DesignBundle, type ProgressEvent, RunRequest, type ValidationReport } from "../src/pipeline/schema.js";
import { beginValidation, createRun, readRun, saveValidation, transition } from "../src/pipeline/records.js";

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

const model = "gpt-6.3-astra";
const launch = { requestedModel: model, timeoutMs: 900000 };
const implementation = { requestedModel: model, exitCode: 0, elapsedMs: 10, termination: "confirmed" } as const;
const evidence = { inputManifestSha256: html.sha256, launch, implementation };
const completed = { status: "completed", ...summary, requestedModel: model } as const;

function validatingRun(proof: Pick<ProgressEvent, "inputManifestSha256" | "launch" | "implementation"> = evidence) {
  const { runId } = createRun(root, { mode: "generate", requestedModel: model });
  transition(root, runId, "created", { status: "awaiting-confirmation" });
  transition(root, runId, "awaiting-confirmation", { status: "fetching" });
  transition(root, runId, "fetching", { status: "verifying" });
  transition(root, runId, "verifying", { status: "prepared", inputManifestSha256: proof.inputManifestSha256 });
  transition(root, runId, "prepared", { status: "awaiting-confirmation" });
  transition(root, runId, "awaiting-confirmation", { status: "implementing" }, { launch: proof.launch });
  transition(root, runId, "implementing", { status: "validating" }, { implementation: proof.implementation });
  return runId;
}

function report(runId: string, startedAt = new Date().toISOString()): ValidationReport {
  const pass = { status: "passed", elapsedMs: 1, exitCode: 0 } as const;
  return { runId, startedAt, finishedAt: new Date().toISOString(),
    checks: { original: pass, protected: pass, diff: pass, test: pass, typecheck: pass, build: pass },
    changes: [{ path: "src/App.tsx", kind: "modified", before: html.sha256, after: "b".repeat(64), patch: "text" }] };
}

function expectRejected(runId: string, attempt: () => unknown) {
  const dir = join(root, runId);
  const snapshot = () => readdirSync(dir).sort().map(name => [name, readFileSync(join(dir, name), "utf8")]);
  const before = snapshot();
  expect(attempt).toThrow();
  expect(snapshot()).toEqual(before);
}

it("replays both confirmations and records requested and reported models separately", () => {
  const runId = validatingRun();
  const validation = report(runId, beginValidation(root, runId).startedAt);
  saveValidation(root, validation);
  const finish = () => transition(root, runId, "validating", { ...completed, validation,
    actualModel: "gpt-6.3-astra-1", usage: { inputTokens: 10 } });
  finish();
  const record = readRun(root, runId);
  expect(record.events.map(e => e.phase)).toEqual(["created", "awaiting-confirmation", "fetching", "verifying",
    "prepared", "awaiting-confirmation", "implementing", "validating"]);
  expect(record.result).toMatchObject({ ...completed, validation, actualModel: "gpt-6.3-astra-1", usage: { inputTokens: 10 } });
  expectRejected(runId, finish);
});

it.each([
  ["missing anchor", { ...evidence, inputManifestSha256: undefined }],
  ["missing launch", { ...evidence, launch: undefined }],
  ["missing implementation", { ...evidence, implementation: undefined }],
  ["nonzero exit", { ...evidence, implementation: { ...implementation, exitCode: 1 } }],
  ["unconfirmed exit", { ...evidence, implementation: { ...implementation, termination: "unconfirmed" } }],
  ["process error", { ...evidence, implementation: { ...implementation, error: "TIMEOUT" } }],
  ["integrity error", { ...evidence, implementation: { ...implementation, integrityError: { phase: "implementing", code: "INTEGRITY" } } }],
  ["wrong implementation model", { ...evidence, implementation: { ...implementation, requestedModel: "other" } }],
  ["wrong launch model", { ...evidence, launch: { ...launch, requestedModel: "other" },
    implementation: { ...implementation, requestedModel: "other" } }],
] as const)("rejects %s at validation start and direct completion", (_, proof) => {
  const runId = validatingRun(proof);
  expectRejected(runId, () => beginValidation(root, runId));
  const validation = report(runId);
  saveValidation(root, validation);
  expectRejected(runId, () => transition(root, runId, "validating", { ...completed, validation }));
});

it("rejects missing, inconsistent and altered completion evidence before publishing anything", () => {
  const runId = validatingRun();
  const validation = report(runId, beginValidation(root, runId).startedAt);
  const finish = () => transition(root, runId, "validating", { ...completed, validation });
  expectRejected(runId, finish);
  saveValidation(root, validation);
  expectRejected(runId, () => transition(root, runId, "validating", completed));
  expectRejected(runId, () => transition(root, runId, "validating", { ...completed, validation, changedFiles: ["src/Other.tsx"] }));
  const path = join(root, runId, "validation.json");
  const foreign = { ...validation, runId: randomUUID() };
  writeFileSync(path, JSON.stringify(foreign));
  expectRejected(runId, () => transition(root, runId, "validating", { ...completed, validation: foreign }));
  writeFileSync(path, JSON.stringify({ ...validation, changes: [] }));
  expectRejected(runId, finish);
});

it("rechecks the implementation start marker even after validation has begun", () => {
  const runId = validatingRun();
  const validation = report(runId, beginValidation(root, runId).startedAt);
  saveValidation(root, validation);
  const marker = join(root, runId, ".implementation-started");
  const original = JSON.parse(readFileSync(marker, "utf8"));
  writeFileSync(marker, JSON.stringify({ ...original, runId: randomUUID() }));
  expectRejected(runId, () => transition(root, runId, "validating", { ...completed, validation }));
});

it("rejects duplicate paths even when the validation and result lists agree", () => {
  const runId = validatingRun();
  const validation = report(runId, beginValidation(root, runId).startedAt);
  validation.changes.push(validation.changes[0]);
  saveValidation(root, validation);
  expectRejected(runId, () => transition(root, runId, "validating", {
    ...completed, validation, changedFiles: validation.changes.map(c => c.path),
  }));
});

it.each(["original", "protected", "diff", "test", "typecheck", "build"] as const)("requires a successful %s check", key => {
  for (const status of ["failed", "not-run"] as const) {
    const runId = validatingRun();
    const validation = report(runId, beginValidation(root, runId).startedAt);
    validation.checks[key] = { status, reason: "PROCESS_FAILED", elapsedMs: 1, exitCode: null };
    saveValidation(root, validation);
    expectRejected(runId, () => transition(root, runId, "validating", { ...completed, validation }));
  }
});

it("reads a legacy completion without granting another execution or completion", () => {
  const runId = validatingRun({});
  const { request, since } = readRun(root, runId);
  const dir = join(root, runId);
  appendFileSync(join(dir, "progress.jsonl"), JSON.stringify({ runId, phase: "validating", status: "completed",
    startedAt: since, finishedAt: since }) + "\n");
  writeFileSync(join(dir, "result.json"), JSON.stringify({ ...completed, runId, startedAt: request.startedAt,
    finishedAt: since, elapsedMs: Date.parse(since) - Date.parse(request.startedAt) }));
  expect(readRun(root, runId).result).toEqual(expect.objectContaining(completed));
  expectRejected(runId, () => transition(root, runId, "awaiting-confirmation", { status: "implementing" }, { launch }));
  expectRejected(runId, () => beginValidation(root, runId));
  expectRejected(runId, () => transition(root, runId, "validating", completed));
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
