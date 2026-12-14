import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { runCodex, type CodexResult } from "../src/providers/codex.js";
import { implementRun } from "../src/pipeline/implement.js";
import { ownAsset } from "./asset-review.js";
import { prepareRun } from "../src/pipeline/stage.js";
import { extractDesignTokens } from "../src/pipeline/tokens.js";
import { readRun } from "../src/pipeline/records.js";
import { SubstitutionAnswer } from "../src/pipeline/schema.js";

vi.mock("../src/providers/codex.js", async original => ({
  ...await original<typeof import("../src/providers/codex.js")>(), runCodex: vi.fn(),
}));
const adapter = vi.mocked(runCodex);
const success: CodexResult = { status: "success", exitCode: 0, elapsedMs: 5, answer: "private-answer",
  usage: { inputTokens: 15, outputTokens: 10 } };
const hash = (data: Buffer | string) => createHash("sha256").update(data).digest("hex");
let root: string;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(process.cwd(), ".implement-test-")));
  adapter.mockReset().mockResolvedValue(success);
});
afterEach(() => {
  vi.useRealTimers();
  rmSync(root, { recursive: true, force: true });
});

const replacement = "public/artworks/blue-hour.svg";
const item = { assetId: "asset-2", replacement, reason: "PRESERVE_EXISTING_ARTWORK" };
const report = (...items: object[]) => JSON.stringify({ substitutions: items });

async function fixture(image = false, substitute = false) {
  const dir = join(root, "artifacts/current");
  mkdirSync(dir, { recursive: true });
  mkdirSync(join(root, "gallery/src"), { recursive: true });
  for (const file of ["package.json", "pnpm-lock.yaml", "tsconfig.json", "index.html", "src/App.tsx", "src/data.ts", "src/App.check.tsx"]) {
    writeFileSync(join(root, "gallery", file), "test");
  }
  const html = substitute ? '<html><img src="missing.webp"></html>' : "<html><main>Gallery</main></html>";
  if (substitute) {
    mkdirSync(join(root, "gallery/public/artworks"), { recursive: true });
    writeFileSync(join(root, "gallery", replacement), "<svg/>");
    writeFileSync(join(root, "gallery/public/artworks/other.svg"), "<svg>other</svg>");
  }
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACklEQVR4nGMAAQAABQABDQottAAAAABJRU5ErkJggg==", "base64");
  writeFileSync(join(dir, "screen.html"), html);
  if (image) writeFileSync(join(dir, "screen.png"), png);
  const terms = { localUse: "unknown", redistribution: "unknown" };
  const source = "screens/one/index.html";
  writeFileSync(join(dir, "asset-manifest.json"), JSON.stringify({
    schemaVersion: 1, provider: "stitch", projectId: "1", screenId: "one", sourceHtmlPath: source,
    htmlPath: "screen.html", screenshotPath: image ? "screen.png" : undefined, constraints: [],
    assets: [
      { id: "html", kind: "html", usage: "design", terms, required: true, status: "downloaded",
        localPath: "screen.html", sourcePath: source, sizeBytes: html.length, mimeType: "text/html", sha256: hash(html) },
      { id: "preview", kind: "screenshot", usage: "reference", terms, required: false,
        ...(image ? { status: "downloaded", localPath: "screen.png", sourcePath: "screens/one/screen.png",
          width: 1, height: 1, sizeBytes: png.length, mimeType: "image/png", sha256: hash(png) }
          : { status: "unavailable", reason: "NOT_ADVERTISED" }) },
      ...(substitute ? [{ id: item.assetId, kind: "image", usage: "img-src", terms, required: true,
        sourcePath: "screens/one/missing.webp", status: "unavailable", reason: "UNSUPPORTED" }] : []),
    ],
  }));
  await extractDesignTokens(dir);
  const run = await prepareRun({ root, target: "gallery", designDirectory: "artifacts/current", request: "gallery",
    acceptedMissing: ["preview"],
    substitutions: substitute ? { [item.assetId]: replacement } : undefined,
    assetReviews: [ownAsset("html", hash(html)), ...(image ? [ownAsset("preview", hash(png))] : [])],
    acceptedTokenReport: hash(readFileSync(join(dir, "tokens.json"))) });
  if (run.status !== "prepared") throw new Error("fixture failed");
  const input = { root, runId: run.runId, model: "gpt-6.3-astra", timeoutMs: 900000,
    executable: process.execPath, approve: vi.fn(async () => true) };
  const record = () => readRun(join(root, "runs/codex"), run.runId);
  return { input, record, dir: run.directory };
}

it.each([false, true])("executes once in work with verified PNG=%s and stops at validating", async image => {
  const { input, record, dir } = await fixture(image);
  const original = readFileSync(join(dir, "request.json"));
  adapter.mockImplementationOnce(async args => {
    expect(record().status).toBe("implementing");
    expect(existsSync(join(dir, ".implementation-started"))).toBe(true);
    writeFileSync(join(args.workingDirectory, "app/src/App.tsx"), "new presentation");
    return success;
  });
  const event = await implementRun(input);
  expect(input.approve).toHaveBeenCalledOnce();
  expect(adapter).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    allowedRoot: root, workingDirectory: join(dir, "work"), mode: "implement", model: input.model,
    imagePath: image ? join(dir, "work/reference/screen.png") : undefined,
    prompt: readFileSync(join(dir, "prompt.txt"), "utf8"), timeoutMs: input.timeoutMs,
  }));
  expect(event).toMatchObject({ status: "validating", implementation: {
    exitCode: 0, termination: "confirmed", requestedModel: input.model, usage: success.usage,
  } });
  expect(event.implementation?.actualModel).toBeUndefined();
  expect(record().events.slice(-3).map(e => e.status)).toEqual(["awaiting-confirmation", "implementing", "validating"]);
  expect(existsSync(join(dir, "result.json"))).toBe(false);
  expect(readFileSync(join(dir, "request.json"))).toEqual(original);
  expect(readFileSync(join(dir, "progress.jsonl"), "utf8")).not.toContain("private-answer");
  expect(readFileSync(join(root, "gallery/src/App.tsx"), "utf8")).toBe("test");
  await expect(implementRun(input)).rejects.toThrow();
  expect(adapter).toHaveBeenCalledOnce();
});

it("records a bounded model report separately from approved replacements and actual changes", async () => {
  const { input, dir, record } = await fixture(false, true);
  const manifest = join(dir, "input-manifest.json");
  const original = readFileSync(manifest);
  const omitted = { assetId: "preview", replacement: "OMITTED", reason: "ASSET_UNAVAILABLE" };
  adapter.mockResolvedValueOnce({ ...success, answer: report(item, omitted) });
  expect((await implementRun(input)).status).toBe("validating");
  expect(record().events.at(-1)?.implementation?.substitutionReport).toEqual({
    status: "reported", source: "model", items: [item, omitted],
  });
  expect(JSON.parse(original.toString()).substitutions).toEqual({ "asset-2": replacement });
  expect(readFileSync(manifest)).toEqual(original);
  expect(readFileSync(join(dir, "work/app/src/App.tsx"), "utf8")).toBe("test");
  expect(adapter.mock.calls[0][0]).not.toHaveProperty("reportTargets");
});

it.each([report(), "[]", report().padEnd(64 * 1024)])("accepts an explicit empty substitution report %#", async answer => {
  const { input, record } = await fixture();
  adapter.mockResolvedValueOnce({ ...success, answer });
  expect((await implementRun(input)).status).toBe("validating");
  expect(record().events.at(-1)?.implementation?.substitutionReport).toEqual({
    status: "reported", source: "model", items: [],
  });
});

it.each([undefined, "", "  "])("distinguishes a missing report from an empty list %#", async answer => {
  const { input, record } = await fixture();
  adapter.mockResolvedValueOnce({ ...success, answer });
  expect((await implementRun(input)).status).toBe("validating");
  expect(record().events.at(-1)?.implementation?.substitutionReport).toEqual({ status: "not-reported" });
});

it.each([
  ["invalid JSON", '{ "substitutions": [private-response'],
  ["unregistered ID", report({ ...item, assetId: "unknown", replacement: "OMITTED" })],
  ["other existing artwork", report({ ...item, replacement: "public/artworks/other.svg" })],
  ["another asset's approved path", report({ ...item, assetId: "preview" })],
  ["override with category", report({ ...item, replacement: "OMITTED" })],
  ["outside path", report({ ...item, replacement: "../private-response.svg" })],
  ["unrecognized reason", report({ ...item, reason: "private-response" })],
  ["duplicate ID", report(item, item)],
  ["extra field", report({ ...item, comment: "Bearer private-response" })],
  ["extra root key", JSON.stringify({ substitutions: [item], note: "private-response" })],
  ["too many items", report(...Array(53).fill(item))],
  ["oversized valid JSON", report(item).padEnd(64 * 1024 + 1)],
])("discards the entire report on %s without failing or retrying implementation", async (_, answer) => {
  const { input, record, dir } = await fixture(false, true);
  const manifest = join(dir, "input-manifest.json");
  const original = readFileSync(manifest);
  adapter.mockResolvedValueOnce({ ...success, answer });
  expect((await implementRun(input)).status).toBe("validating");
  expect(record().events.at(-1)?.implementation?.substitutionReport).toEqual({ status: "invalid" });
  expect(readFileSync(join(dir, "progress.jsonl"), "utf8")).not.toMatch(/private-response|blue-hour|PRESERVE_EXISTING_ARTWORK/);
  expect(readFileSync(manifest)).toEqual(original);
  expect(adapter).toHaveBeenCalledOnce();
});

it("bounds the count independently of duplicate IDs and limits each identifier and path", () => {
  const substitutions = Array.from({ length: 52 }, (_, i) => ({ ...item, assetId: "asset-" + i }));
  expect(SubstitutionAnswer.safeParse({ substitutions }).success).toBe(true);
  expect(SubstitutionAnswer.safeParse({ substitutions: [...substitutions, { ...item, assetId: "extra" }] }).success).toBe(false);
  for (const fields of [{ assetId: "a-".repeat(49) }, { replacement: "public/artworks/" + "x/".repeat(250) + "a.svg" }]) {
    expect(SubstitutionAnswer.safeParse({ substitutions: [{ ...item, ...fields }] }).success).toBe(false);
  }
});

it("reads a legacy implementation event without inventing a report", async () => {
  const { input, record, dir } = await fixture();
  await implementRun(input);
  const path = join(dir, "progress.jsonl");
  const legacy = readFileSync(path, "utf8").trimEnd().split("\n").map(line => {
    const event = JSON.parse(line);
    if (event.implementation) delete event.implementation.substitutionReport;
    return JSON.stringify(event);
  }).join("\n") + "\n";
  writeFileSync(path, legacy);
  expect(record().status).toBe("validating");
  expect(record().events.at(-1)?.implementation?.substitutionReport).toBeUndefined();
  await expect(implementRun(input)).rejects.toThrow("RUN_NOT_READY");
  expect(readFileSync(path, "utf8")).toBe(legacy);
});

it("requires a model, explicit confirmation callback and verified executable", async () => {
  const { input, record } = await fixture();
  await expect(implementRun({ ...input, model: "" })).rejects.toThrow();
  await expect(implementRun({ ...input, approve: undefined! })).rejects.toThrow();
  expect(record().status).toBe("prepared");
  expect(await implementRun({ ...input, executable: "codex" })).toMatchObject({ status: "failed", error: { code: "CONFIG" } });
  expect(input.approve).not.toHaveBeenCalled();
  expect(adapter).not.toHaveBeenCalled();
});

it("never starts after refusal", async () => {
  const { input, record, dir } = await fixture();
  input.approve.mockResolvedValue(false);
  expect((await implementRun(input)).status).toBe("cancelled");
  expect(record().result?.status).toBe("cancelled");
  expect(existsSync(join(dir, ".implementation-started"))).toBe(false);
  expect(adapter).not.toHaveBeenCalled();
});

it("cancels while the approval callback is still pending", async () => {
  const { input, dir } = await fixture();
  const controller = new AbortController();
  input.approve.mockImplementationOnce(() => {
    controller.abort();
    return new Promise<boolean>(() => {});
  });
  expect((await implementRun({ ...input, signal: controller.signal })).status).toBe("cancelled");
  expect(existsSync(join(dir, ".implementation-started"))).toBe(false);
  expect(adapter).not.toHaveBeenCalled();
});

it("refuses a previous start even if the journal still ends with prepared", async () => {
  const { input, dir } = await fixture();
  writeFileSync(join(dir, ".implementation-started"), "prior");
  await expect(implementRun(input)).rejects.toThrow();
  expect(input.approve).not.toHaveBeenCalled();
  expect(adapter).not.toHaveBeenCalled();
});

it("only accepts one concurrent caller", async () => {
  const { input } = await fixture();
  const results = await Promise.allSettled([implementRun(input), implementRun(input)]);
  expect(results.map(v => v.status)).toEqual(["fulfilled", "rejected"]);
  expect(input.approve).toHaveBeenCalledOnce();
  expect(adapter).toHaveBeenCalledOnce();
});

it.each(["prompt.txt", "work/reference/screen.html", "input-manifest.json"])("rechecks %s after approval", async file => {
  const { input, dir } = await fixture();
  input.approve.mockImplementationOnce(async () => {
    if (file.endsWith(".html")) rmSync(join(dir, file));
    else writeFileSync(join(dir, file), "changed");
    return true;
  });
  expect(await implementRun(input)).toMatchObject({ status: "failed", error: { code: "INTEGRITY", file } });
  expect(adapter).not.toHaveBeenCalled();
});

it("rejects a prepared record with unresolved local use", async () => {
  const { input, dir } = await fixture();
  // Model an older producer that committed an incomplete decision set.
  const path = join(dir, "input-manifest.json");
  const data = JSON.parse(readFileSync(path, "utf8"));
  data.verifiedLocalUse = data.assetReviews.map((r: { sha256: string }) => r.sha256);
  delete data.assetReviews;
  const bytes = JSON.stringify(data);
  const progress = join(dir, "progress.jsonl");
  writeFileSync(progress, readFileSync(progress, "utf8").replace(hash(readFileSync(path)), hash(bytes)));
  writeFileSync(path, bytes);
  expect(await implementRun(input)).toMatchObject({ status: "failed", error: { code: "TERMS" } });
  expect(adapter).not.toHaveBeenCalled();
});

it.each(["src/data.ts", "src/App.check.tsx", "original", "baseline", "reference"])("retains and detects damage to %s", async field => {
  const { input, dir } = await fixture();
  const file = field === "original" ? join(root, "gallery/src/App.tsx")
    : field === "baseline" ? join(dir, "baseline/app/src/App.tsx")
    : field === "reference" ? join(dir, "work/reference/screen.html") : join(dir, "work/app", field);
  adapter.mockImplementationOnce(async () => {
    writeFileSync(file, "changed");
    return success;
  });
  expect(await implementRun(input)).toMatchObject({ status: "failed", error: { code: "INTEGRITY" } });
  expect(readFileSync(file, "utf8")).toBe("changed");
});

it.each(["MODEL_UNAVAILABLE", "PROCESS_FAILED", "TIMEOUT"] as const)("records %s without retry", async code => {
  const { input, record } = await fixture();
  adapter.mockResolvedValueOnce({ status: "failed", exitCode: 1, elapsedMs: 10,
    error: code === "TIMEOUT" ? code : "PROCESS_FAILED",
    diagnostic: code === "MODEL_UNAVAILABLE" ? { stderr: code, turnCompleted: false } : undefined });
  expect(await implementRun(input)).toMatchObject({ status: "failed", error: { code } });
  expect(record().result?.error?.code).toBe(code);
  expect(adapter).toHaveBeenCalledOnce();
});

it("records elapsed time and stops the heartbeat on cancellation", async () => {
  const { input, record } = await fixture();
  const controller = new AbortController();
  const started = Promise.withResolvers<void>();
  adapter.mockImplementationOnce(({ signal }) => new Promise(done => {
    signal?.addEventListener("abort", () => done({ status: "cancelled", error: "CANCELLED",
      elapsedMs: 60000, termination: "unconfirmed", exitCode: null }), { once: true });
    started.resolve();
  }));
  vi.useFakeTimers();
  const result = implementRun({ ...input, signal: controller.signal });
  await started.promise;
  vi.advanceTimersByTime(60000);
  controller.abort();
  expect(await result).toMatchObject({ status: "cancelled", implementation: { termination: "unconfirmed" } });
  vi.advanceTimersByTime(60000);
  expect(record().heartbeats.map(b => b.elapsedMs)).toEqual([30000, 60000]);
  expect(vi.getTimerCount()).toBe(0);
});

it.each(["success", "failure"])("clears the heartbeat on %s", async status => {
  const { input, record } = await fixture();
  vi.useFakeTimers();
  if (status === "failure") adapter.mockRejectedValueOnce(new Error("private"));
  expect((await implementRun(input)).status).toBe(status === "success" ? "validating" : "failed");
  vi.advanceTimersByTime(60000);
  expect(record().heartbeats).toEqual([]);
  expect(vi.getTimerCount()).toBe(0);
});

it("omits exception text and preserves incomplete implementation files", async () => {
  const { input, dir, record } = await fixture();
  adapter.mockImplementationOnce(async () => {
    writeFileSync(join(dir, "work/app/src/App.tsx"), "partial");
    throw new Error("Bearer private-value");
  });
  expect((await implementRun(input)).status).toBe("failed");
  expect(JSON.stringify(record())).not.toContain("private-value");
  expect(readFileSync(join(dir, "work/app/src/App.tsx"), "utf8")).toBe("partial");
  await expect(implementRun(input)).rejects.toThrow();
  expect(adapter).toHaveBeenCalledOnce();
});
