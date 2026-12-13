import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { readRun, transition } from "../src/pipeline/records.js";
import { ownAsset } from "./asset-review.js";
import { prepareRun } from "../src/pipeline/stage.js";
import { extractDesignTokens } from "../src/pipeline/tokens.js";
import { validateRun } from "../src/pipeline/validate.js";

const spawn = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", () => ({ spawn }));

const hash = (text: string) => createHash("sha256").update(text).digest("hex");
let base: string, template: string, root: string, runs: string, runId: string, run: string, app: string;
let isolation: { dockerExecutable: string; imageId: string };
const options = () => ({ root, runId, isolation });
const state = () => readRun(runs, runId);

beforeAll(async () => {
  base = realpathSync(mkdtempSync(join(process.cwd(), ".validate-test-")));
  template = join(base, "template");
  const gallery = join(template, "gallery");
  const design = join(template, "artifacts/test");
  mkdirSync(design, { recursive: true });
  mkdirSync(gallery);
  for (const name of ["src", "index.html", "vite.config.ts", "tsconfig.json", "package.json", "pnpm-lock.yaml"]) {
    cpSync(join("examples/gallery", name), join(gallery, name), { recursive: true });
  }
  const html = "<html>Gallery</html>";
  writeFileSync(join(design, "screen.html"), html);
  writeFileSync(join(design, "asset-manifest.json"), JSON.stringify({
    provider: "stitch", schemaVersion: 1, projectId: "1", screenId: "one", sourceHtmlPath: "home/index.html",
    htmlPath: "screen.html", constraints: [], assets: [{
      id: "html", usage: "design", required: true, kind: "html", status: "downloaded", mimeType: "text/html",
      sourcePath: "home/index.html", localPath: "screen.html", sizeBytes: html.length, sha256: hash(html),
      terms: { localUse: "verified", redistribution: "unknown" },
    }],
  }));
  await extractDesignTokens(design);
  const prepared = await prepareRun({ root: template, target: "gallery", designDirectory: "artifacts/test",
    assetReviews: [ownAsset("html", hash(html))],
    acceptedTokenReport: hash(readFileSync(join(design, "tokens.json"), "utf8")), request: "Gallery" });
  if (prepared.status !== "prepared") throw new Error("fixture failed");
  runId = prepared.runId;
  const dockerExecutable = join(base, process.platform === "win32" ? "docker.exe" : "docker");
  writeFileSync(dockerExecutable, "", { mode: 0o700 });
  isolation = { dockerExecutable, imageId: "sha256:" + "a".repeat(64) };
}, 20000);

function start(verified = true) {
  transition(runs, runId, "prepared", { status: "awaiting-confirmation" });
  const launch = { requestedModel: "gpt-6.3-astra", timeoutMs: 900000 };
  transition(runs, runId, "awaiting-confirmation", { status: "implementing" }, { launch });
  transition(runs, runId, "implementing", { status: "validating" }, verified ? {
    implementation: { requestedModel: launch.requestedModel, exitCode: 0, elapsedMs: 500, termination: "confirmed",
      usage: { inputTokens: 100 } },
  } : {});
}

function child(code: number | null | "wait" = 0, onStart?: (output: PassThrough) => void) {
  const stdout = new PassThrough();
  const processMock = Object.assign(new EventEmitter(), {
    stdout, stderr: new PassThrough(), stdin: new PassThrough(), kill: vi.fn(),
  });
  processMock.stdin.resume();
  queueMicrotask(() => {
    onStart?.(stdout);
    if (code !== "wait") processMock.emit("close", code);
  });
  return processMock;
}

beforeEach(() => {
  root = mkdtempSync(join(base, "case-"));
  cpSync(template, root, { recursive: true });
  runs = join(root, "runs/codex");
  run = join(runs, runId);
  app = join(run, "work/app");
  spawn.mockReset().mockImplementation(() => child());
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});
afterAll(() => rmSync(base, { recursive: true, force: true }));

it("only completes after three isolated fixed commands and records a bounded diff and final result", async () => {
  start();
  vi.stubEnv("STITCH_API_KEY", "private-key");
  vi.stubEnv("OPENAI_API_KEY", "private-token");
  vi.stubEnv("DOCKER_HOST", "tcp://invalid");
  const previous = readFileSync(join(app, "src/App.tsx"), "utf8");
  writeFileSync(join(app, "src/App.tsx"), previous + "\n// new layout\n");
  writeFileSync(join(app, "src/Card.tsx"), "export const title = 'new';\n");
  writeFileSync(join(app, "src/hero.png"), Buffer.from([0, 255, 1, 2]));
  rmSync(join(app, "src/styles.css"));
  mkdirSync(join(app, "dist"));
  writeFileSync(join(app, "dist/ignore.js"), "ignored");
  expect((await validateRun(options())).status).toBe("completed");
  expect(spawn).toHaveBeenCalledTimes(3);
  for (const [index, [exe, args, opts]] of spawn.mock.calls.entries()) {
    expect(exe).toBe(isolation.dockerExecutable);
    expect(opts.shell).toBe(false);
    expect(opts.cwd).toBe(join(run, ".validation-cli"));
    expect(Object.keys(opts.env).every(k => k === "SystemRoot")).toBe(true);
    expect(args).toEqual(expect.arrayContaining(["--network=none", "--pull=never", "--read-only",
      "--cap-drop=ALL", "--user=10001:10001", isolation.imageId]));
    expect(args.join(" ")).toContain(["vitest/vitest.mjs", "typescript/bin/tsc", "vite/bin/vite.js"][index]);
    expect(args.join(" ")).not.toMatch(/private-key|private-token|tcp:\/\/invalid|--mount/);
  }
  const { result } = state();
  expect(result).toMatchObject({ requestedModel: "gpt-6.3-astra", usage: { inputTokens: 100 },
    downloadedAssets: 1, missingAssets: 0, status: "completed" });
  const report = JSON.parse(readFileSync(join(run, "validation.json"), "utf8"));
  expect(report).toEqual(result?.validation);
  expect(report.changes).toEqual(expect.arrayContaining([
    expect.objectContaining({ kind: "added", path: "src/Card.tsx", before: null }),
    expect.objectContaining({ kind: "modified", path: "src/App.tsx", before: hash(previous) }),
    expect.objectContaining({ kind: "deleted", path: "src/styles.css", after: null }),
    expect.objectContaining({ kind: "added", path: "src/hero.png", patch: "binary" }),
  ]));
  expect(result?.changedFiles).toHaveLength(4);
  const patch = readFileSync(join(run, "changes.patch"), "utf8");
  expect(patch).toContain("+// new layout");
  expect(patch).not.toMatch(/ignored|private-token|\0/);
  const saved = readFileSync(join(run, "result.json"), "utf8");
  await expect(validateRun(options())).rejects.toThrow();
  expect(readFileSync(join(run, "result.json"), "utf8")).toBe(saved);
}, 15000);

it("rejects prepared runs and missing implementation evidence", async () => {
  await expect(validateRun(options())).rejects.toThrow();
  start(false);
  await expect(validateRun(options())).rejects.toThrow();
  expect(spawn).not.toHaveBeenCalled();
});

it.each(["test", "typecheck", "build"] as const)("stops at %s and preserves artifacts", async step => {
  start();
  const count = ["test", "typecheck", "build"].indexOf(step);
  for (let i = 0; i < count; i++) spawn.mockImplementationOnce(() => child());
  spawn.mockImplementationOnce(() => child(1, output => output.write("private output")));
  writeFileSync(join(app, "src/App.tsx"), "partial");
  expect((await validateRun(options())).status).toBe("failed");
  expect(spawn).toHaveBeenCalledTimes(count + 1);
  const report = state().result?.validation;
  expect(report?.checks[step]).toMatchObject({ status: "failed", exitCode: 1 });
  if (step !== "build") expect(report?.checks.build.status).toBe("not-run");
  expect(JSON.stringify(report)).not.toContain("private output");
  expect(readFileSync(join(run, "changes.patch"), "utf8")).toContain("+partial");
  expect(readFileSync(join(app, "src/App.tsx"), "utf8")).toBe("partial");
});

it.each(["gallery/src/App.tsx", "baseline/app/src/App.tsx", "work/app/src/App.check.tsx",
  "work/app/package.json", "work/reference/screen.html", "design/screen.html"])("detects mutation before commands: %s", async name => {
  start();
  writeFileSync(join(name.startsWith("gallery") ? root : run, name), '{"scripts":{"test":"bad-command"}}');
  expect((await validateRun(options())).status).toBe("failed");
  expect(spawn).not.toHaveBeenCalled();
  const checks = state().result?.validation?.checks;
  expect(checks?.[name.startsWith("gallery") ? "original" : "protected"].status).toBe("failed");
  expect(checks?.test.status).toBe("not-run");
});

it("does not fall back to host execution or accept arbitrary image references", async () => {
  start();
  expect((await validateRun({ root, runId, isolation: { ...isolation, imageId: "latest" } })).status).toBe("failed");
  expect(state().result?.validation?.checks.test).toMatchObject({ status: "not-run", reason: "ISOLATION_UNAVAILABLE" });
  expect(spawn).not.toHaveBeenCalled();
});

it("records unavailable isolation as not-run even when the executable exists", async () => {
  start();
  spawn.mockImplementation(() => child(125));
  await validateRun(options());
  expect(state().result?.validation?.checks.test).toMatchObject({ status: "not-run", reason: "ISOLATION_UNAVAILABLE" });
  expect(state().status).toBe("failed");
  expect(spawn).toHaveBeenCalledOnce();
});

it.each(["timeout", "cancel", "output", "crash"])("handles %s without passing or retrying", async reason => {
  start();
  const controller = new AbortController();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  spawn.mockImplementationOnce(() => child(reason === "crash" ? null : "wait", out => {
    if (reason === "cancel") controller.abort();
    if (reason === "output") out.write(Buffer.alloc(1024 * 1024 + 1));
  }));
  const pending = validateRun({ ...options(), signal: controller.signal });
  if (reason === "timeout") vi.advanceTimersByTime(180000);
  const event = await pending;
  expect(event.status).toBe(reason === "cancel" ? "cancelled" : "failed");
  expect(state().result?.validation?.checks.test.reason).toBe(
    { timeout: "TIMEOUT", cancel: "CANCELLED", output: "OUTPUT_LIMIT", crash: "PROCESS_FAILED" }[reason]);
  expect(spawn.mock.calls.filter(([, args]) => args.includes("run"))).toHaveLength(1);
});

it("bounds text patches, redacts sensitive changes and retains hashes", async () => {
  start();
  writeFileSync(join(app, "src/huge.css"), "a ".repeat(150000));
  writeFileSync(join(app, "src/other.tsx"), 'const password = "do-not-log";');
  const event = await validateRun(options());
  expect(event.status).toBe("failed");
  expect(state().result?.validation?.changes.map(c => c.patch)).toEqual(["size-limit", "redacted"]);
  expect(readFileSync(join(run, "changes.patch"), "utf8")).not.toMatch(/do-not-log|a a a a/);
  expect(spawn).not.toHaveBeenCalled();
});

it("never overwrites an existing result", async () => {
  start();
  const file = join(run, "result.json");
  writeFileSync(file, "preserved");
  await expect(validateRun(options())).rejects.toThrow();
  expect(readFileSync(file, "utf8")).toBe("preserved");
  expect(spawn).not.toHaveBeenCalled();
});

it("rejects concurrent validation and detects source changes during the checks", async () => {
  start();
  spawn.mockImplementationOnce(() => child(0, () => writeFileSync(join(root, "gallery/src/App.tsx"), "changed")));
  const first = validateRun(options());
  await expect(validateRun(options())).rejects.toThrow();
  expect((await first).status).toBe("failed");
  expect(state().result?.validation?.checks.original.status).toBe("failed");
  expect(spawn).toHaveBeenCalledOnce();
});

it("does not start a process after cancellation", async () => {
  start();
  expect((await validateRun({ ...options(), signal: AbortSignal.abort() })).status).toBe("cancelled");
  expect(state().result?.validation?.checks.test.status).toBe("not-run");
  expect(spawn).not.toHaveBeenCalled();
});

it("defaults to not-run without a trusted isolation profile", async () => {
  start();
  expect((await validateRun({ root, runId })).status).toBe("failed");
  expect(state().result?.validation?.checks.test.reason).toBe("ISOLATION_UNAVAILABLE");
  expect(spawn).not.toHaveBeenCalled();
});
