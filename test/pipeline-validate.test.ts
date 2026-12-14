import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { readRun, transition } from "../src/pipeline/records.js";
import { ownAsset } from "./asset-review.js";
import { digest, grayscaleJpeg } from "./fixtures/st011-gallery/mock.js";
import { prepareRun } from "../src/pipeline/stage.js";
import { extractDesignTokens } from "../src/pipeline/tokens.js";
import { PipelineResult, ValidationCheck } from "../src/pipeline/schema.js";
import { crc32, deflateSync } from "node:zlib";
import { runCli } from "../src/cli.js";
import { captureRun } from "../src/pipeline/capture.js";
import { validateRun } from "../src/pipeline/validate.js";

const spawn = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", () => ({ spawn }));

const hash = (text: string) => createHash("sha256").update(text).digest("hex");
let base: string, template: string, root: string, runs: string, runId: string, run: string, app: string;
let templateRunId: string;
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
  templateRunId = prepared.runId;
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
  runId = templateRunId;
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
  expect(result?.warnings).toBeUndefined();
  expect(PipelineResult.safeParse({ ...result, warnings: ["NO_CHANGES"] }).success).toBe(false);
  const patch = readFileSync(join(run, "changes.patch"), "utf8");
  expect(patch).toContain("+// new layout");
  expect(patch).not.toMatch(/ignored|private-token|\0/);
  const saved = readFileSync(join(run, "result.json"), "utf8");
  await expect(validateRun(options())).rejects.toThrow();
  expect(readFileSync(join(run, "result.json"), "utf8")).toBe(saved);
}, 15000);

it("runs all checks and stores NO_CHANGES once on the completed result only", async () => {
  start();
  expect((await validateRun(options())).status).toBe("completed");
  expect(spawn).toHaveBeenCalledTimes(3);
  const result = state().result!;
  expect(result).toMatchObject({ changedFiles: [], warnings: ["NO_CHANGES"], validation: { runId, changes: [] } });
  expect(Object.values(result.validation!.checks).map(c => c.status)).toEqual(Array(6).fill("passed"));
  expect(readFileSync(join(run, "changes.patch"), "utf8")).toBe("");
  expect(readFileSync(join(run, "result.json"), "utf8").match(/NO_CHANGES/g)).toHaveLength(1);
  expect(readFileSync(join(run, "validation.json"), "utf8")).not.toContain("NO_CHANGES");
  expect(JSON.parse(readFileSync(join(run, "validation.json"), "utf8"))).toEqual(result.validation);
  expect(PipelineResult.safeParse({ ...result, warnings: ["NO_CHANGES", "NO_CHANGES"] }).success).toBe(false);
  expect(PipelineResult.safeParse({ ...result, validation: undefined }).success).toBe(false);
});

it("does not warn for an unchanged app that fails validation", async () => {
  start();
  spawn.mockImplementationOnce(() => child(1));
  expect((await validateRun(options())).status).toBe("failed");
  const result = state().result!;
  expect(result.validation).toMatchObject({ changes: [], checks: { diff: { status: "passed" }, test: { status: "failed" } } });
  expect(result.warnings).toBeUndefined();
  expect(PipelineResult.safeParse({ ...result, warnings: ["NO_CHANGES"] }).success).toBe(false);
});

it("does not interpret an empty change list from a failed snapshot as NO_CHANGES", async () => {
  start();
  writeFileSync(join(app, "unexpected.txt"), "outside the Gallery inventory");
  expect((await validateRun(options())).status).toBe("failed");
  const result = state().result!;
  expect(result.validation).toMatchObject({ changes: [], checks: { diff: { status: "failed", reason: "DIFF_LIMIT" } } });
  expect(result.warnings).toBeUndefined();
  expect(spawn).not.toHaveBeenCalled();
});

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

const containerId = "c".repeat(64);
type Observation = "running" | "created" | "exited" | "missing" | "foreign" | "renamed" | "replaced" | "offline" | "wait";

function interrupt(observations: Observation[], kill: number | "wait" = 0, cliExits = true) {
  start();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const controller = new AbortController();
  const cli = child("wait");
  if (cliExits) cli.kill.mockImplementation(() => cli.emit("close", 0));
  const commands: string[][] = [];
  let name: string, owner: string;
  spawn.mockImplementation((_exe, args: string[]) => {
    if (args.includes("run")) {
      name = args[args.indexOf("--name") + 1];
      owner = args[args.indexOf("--label") + 1].split("=")[1];
      return cli;
    }
    commands.push(args);
    if (args.includes("kill")) return child(kill);
    const next = observations.shift();
    if (!next || next === "offline") return child(1, out => out.write("private error"));
    if (next === "wait") return child("wait");
    const id = next === "replaced" ? "d".repeat(64) : containerId;
    const status = ["foreign", "renamed", "replaced"].includes(next) ? "running" : next;
    return child(0, out => {
      if (next !== "missing") out.write([id, next === "renamed" ? "other" : name, status,
        next === "foreign" ? "another-run" : owner].join(" ") + "\n");
    });
  });
  const pending = validateRun({ ...options(), signal: controller.signal });
  controller.abort();
  return { pending, cli, commands };
}

it("waits for the kill and a subsequent state check even when the run CLI closes successfully", async () => {
  const { pending, cli, commands } = interrupt(["running", "wait"], "wait");
  cli.stdout.write(Buffer.alloc(1024 * 1024 + 1));
  await vi.advanceTimersByTimeAsync(0);
  expect(state().status).toBe("validating");
  const args = spawn.mock.calls[0][1] as string[];
  const label = args[args.indexOf("--label") + 1];
  expect(label).toContain("ai-design-harness.validation=" + runId + ".test.");
  expect(commands[0]).toContain("label=" + label);
  expect(commands.at(-1)?.slice(-2)).toEqual(["kill", containerId]);
  spawn.mock.results.at(-1)!.value.emit("close", 0);
  await vi.advanceTimersByTimeAsync(0);
  expect(state().status).toBe("validating");
  expect(commands.at(-1)).toContain("ls");
  spawn.mock.results.at(-1)!.value.emit("close", 0);
  expect((await pending).status).toBe("cancelled");
  expect(commands.filter(args => args.includes("kill"))).toHaveLength(1);
  expect(cli.kill).toHaveBeenCalledOnce();
  expect(state().result?.validation?.checks.test).toMatchObject({ reason: "CANCELLED", termination: "confirmed" });
});

it.each([
  ["running", ["running", "exited"], 0, undefined, 1],
  ["already stopped", ["exited"], 0, undefined, 0],
  ["late creation", ["missing", "created", "running", "missing"], 0, undefined, 1],
  ["never observed", Array(4).fill("missing"), 0, "NOT_OBSERVED", 0],
  ["still starting", Array(4).fill("created"), 0, "STILL_ACTIVE", 0],
  ["daemon unavailable", ["offline"], 0, "STATE_UNAVAILABLE", 0],
  ["state check timeout", ["wait"], 0, "STATE_UNAVAILABLE", 0],
  ["foreign label", ["foreign"], 0, "IDENTITY_MISMATCH", 0],
  ["wrong name", ["renamed"], 0, "IDENTITY_MISMATCH", 0],
  ["changed ID", ["created", "replaced"], 0, "IDENTITY_MISMATCH", 0],
  ["kill failed", ["running", "running", "running"], 1, "STILL_ACTIVE", 1],
  ["kill timeout", ["running", "running", "running"], "wait", "STILL_ACTIVE", 1],
  ["failed kill but already exited", ["running", "exited"], 1, undefined, 1],
  ["lost daemon after kill", ["running", "offline"], 0, "STATE_UNAVAILABLE", 1],
  ["timed out after kill", ["running", "wait"], 0, "STATE_UNAVAILABLE", 1],
  ["still running after successful kill", Array(3).fill("running"), 0, "STILL_ACTIVE", 1],
] as const)("bounds cleanup for %s", async (_, observations, kill, failure, kills) => {
  const { pending, commands } = interrupt([...observations], kill);
  await vi.advanceTimersByTimeAsync(15_000);
  expect((await pending).status).toBe("cancelled");
  const check = state().result!.validation!.checks.test;
  expect(check).toMatchObject({ termination: failure ? "unconfirmed" : "confirmed", reason: "CANCELLED", status: "cancelled" });
  expect(check.terminationReason).toBe(failure);
  expect(commands.length).toBeLessThanOrEqual(7);
  expect(commands.filter(args => args.includes("kill"))).toHaveLength(kills);
  for (const args of commands) {
    if (args.includes("kill")) expect(args.at(-1)).toBe(containerId);
    else expect(args).toEqual(expect.arrayContaining(["container", "ls", "--all", "--no-trunc", "--filter"]));
  }
  expect(readFileSync(join(run, "validation.json"), "utf8")).not.toContain("private error");
});

it("keeps the result unconfirmed when the run CLI never exits", async () => {
  const { pending } = interrupt(["exited"], 0, false);
  expect((await pending).status).toBe("cancelled");
  expect(state().result?.validation?.checks.test).toMatchObject({
    termination: "unconfirmed", terminationReason: "CLI_UNCONFIRMED",
  });
});

it("records not-started when Docker cannot spawn", async () => {
  start();
  spawn.mockImplementationOnce(() => { throw new Error("spawn failed"); });
  expect((await validateRun(options())).status).toBe("failed");
  expect(state().result?.validation?.checks.test).toMatchObject({ termination: "not-started", status: "not-run" });
  expect(spawn).toHaveBeenCalledOnce();
});

it("does not accept an unconfirmed stop as a successful validation check", () => {
  expect(ValidationCheck.safeParse({ status: "passed", termination: "unconfirmed", exitCode: 0, elapsedMs: 1 }).success).toBe(false);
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
  await vi.runAllTimersAsync();
  const event = await pending;
  expect(event.status).toBe(reason === "cancel" ? "cancelled" : "failed");
  expect(state().result?.validation?.checks.test.termination).toBe("unconfirmed");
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
  expect(state().result?.validation?.checks.test).toMatchObject({ status: "not-run", termination: "not-started" });
  expect(spawn).not.toHaveBeenCalled();
});

it("defaults to not-run without a trusted isolation profile", async () => {
  start();
  expect((await validateRun({ root, runId })).status).toBe("failed");
  expect(state().result?.validation?.checks.test.reason).toBe("ISOLATION_UNAVAILABLE");
  expect(spawn).not.toHaveBeenCalled();
});

function captureOutput() {
  function int(value: number) {
    const bytes = Buffer.alloc(4);
    bytes.writeUInt32BE(value);
    return bytes;
  }
  function chunk(type: string, bytes: Buffer) {
    const content = Buffer.concat([Buffer.from(type), bytes]);
    return Buffer.concat([int(bytes.length), content, int(crc32(content))]);
  }
  function frame(name: string, width: number, height: number) {
    const png = Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"),
      chunk("IHDR", Buffer.concat([int(width), int(height), Buffer.from([8, 0, 0, 0, 0])])),
      chunk("IDAT", deflateSync(Buffer.alloc((width + 1) * height))), chunk("IEND", Buffer.alloc(0))]);
    return { name, png: png.toString("base64"),
      checks: { javascriptErrors: 1, pageErrors: 2, brokenImages: 3, horizontalOverflow: name === "mobile" } };
  }
  return { chromium: "140.0.0.0", shots: [frame("desktop", 1440, 900), frame("mobile", 390, 844)] };
}

async function completedGallery() {
  start();
  writeFileSync(join(app, "src/App.tsx"), "export default function App(){ return null }");
  expect((await validateRun(options())).status).toBe("completed");
  const output = JSON.stringify(captureOutput());
  spawn.mockReset().mockImplementation(() => child(0, stream => stream.end(output)));
}

it("captures a completed run via the CLI in separate isolated containers without changing the app or journal", async () => {
  const original = readFileSync(join(root, "gallery/src/App.tsx"));
  await completedGallery();
  const result = readFileSync(join(run, "result.json"));
  const progress = readFileSync(join(run, "progress.jsonl"));
  const print = vi.fn();
  expect(await runCli(["capture", "--run", runId, "--docker-executable", isolation.dockerExecutable,
    "--image-id", isolation.imageId], { root, signal: new AbortController().signal, print })).toBe(0);
  const report = print.mock.calls[0][0];
  expect(report.status).toBe("captured");
  expect(report.conditions.viewports).toEqual([{ name: "desktop", width: 1440, height: 900 },
    { name: "mobile", width: 390, height: 844 }]);
  expect(spawn).toHaveBeenCalledTimes(2);
  for (const [, args] of spawn.mock.calls) {
    expect(args).toEqual(expect.arrayContaining(["--network=none", "--read-only", "--init", "--user=10001:10001",
      "--pull=never", "--cap-drop=ALL", "--rm", "/opt/capture/run.mjs", JSON.stringify(report.conditions)]));
    expect(args).not.toContain("--mount");
  }
  const saved = join(root, report.directory);
  expect(JSON.parse(readFileSync(join(saved, "capture.json"), "utf8"))).toEqual(report);
  for (const phase of ["before", "after"]) {
    for (const view of report.conditions.viewports) {
      const file = phase + "-" + view.name + ".png";
      const png = readFileSync(join(saved, file));
      expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([view.width, view.height]);
      expect(report.shots).toContainEqual({ file, sha256: createHash("sha256").update(png).digest("hex"),
        checks: { javascriptErrors: 1, pageErrors: 2, brokenImages: 3, horizontalOverflow: view.name === "mobile" } });
    }
  }
  const repeat = await captureRun(options());
  expect(repeat.status).toBe("captured");
  expect("directory" in repeat && repeat.directory).not.toBe(report.directory);
  expect(readFileSync(join(root, "gallery/src/App.tsx"))).toEqual(original);
  expect(readFileSync(join(run, "result.json"))).toEqual(result);
  expect(readFileSync(join(run, "progress.jsonl"))).toEqual(progress);
});

it("refuses unvalidated or changed capture inputs", async () => {
  expect((await captureRun(options())).status).toBe("failed");
  expect(spawn).not.toHaveBeenCalled();
  await completedGallery();
  writeFileSync(join(app, "src/App.tsx"), "changed again");
  expect((await captureRun(options())).status).toBe("failed");
  expect(spawn).not.toHaveBeenCalled();
});

it.each(["server", "malformed", "viewport", "timeout", "cancel"])("fails safely on capture %s", async mode => {
  await completedGallery();
  const controller = new AbortController();
  const interrupted = mode === "timeout" || mode === "cancel";
  const output = captureOutput();
  output.shots.reverse();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  spawn.mockImplementationOnce(() => child(interrupted ? "wait" : mode === "server" ? 11 : 0, stream => {
    if (mode === "cancel") controller.abort();
    else if (!interrupted) stream.end(mode === "viewport" ? JSON.stringify(output) : "private-error");
  })).mockImplementation(() => child(0));
  const pending = captureRun({ ...options(), signal: controller.signal });
  await vi.runAllTimersAsync();
  const report = await pending;
  expect(report.status).toBe(mode === "cancel" ? "cancelled" : "failed");
  expect(report.reason).toBe(({ server: "SERVER", malformed: "INVALID_CAPTURE", viewport: "INVALID_CAPTURE",
    timeout: "TIMEOUT", cancel: "CANCELLED" })[mode]);
  expect(JSON.stringify(report)).not.toContain("private-error");
  expect(spawn.mock.calls.filter(([, args]) => args.includes("run"))).toHaveLength(1);
  if (interrupted) {
    expect(spawn.mock.results[0].value.kill).toHaveBeenCalledWith("SIGKILL");
    expect("attempts" in report && report.attempts[0].termination).toBe("unconfirmed");
  }
});

function inventory(dir: string) {
  return readdirSync(dir, { recursive: true, withFileTypes: true }).filter(f => f.isFile())
    .map(f => [join(f.parentPath, f.name), createHash("sha256").update(readFileSync(join(f.parentPath, f.name))).digest("hex")]);
}

it.each([
  ["image", 3, "ROUND_LIMIT"], ["timeout", 1, "TIMEOUT"],
  ["success", 3, "ROUND_LIMIT"], ["invalid", 1, "INVALID_EVALUATION"], ["sensitive", 1, "INVALID_EVALUATION"],
  ["regression", 2, "VALIDATION"], ["implementation", 2, "PROCESS_FAILED"], ["cancel", 1, "CANCELLED"],
  ["refuse", 0, "DECLINED"], ["refuse-write", 1, "DECLINED"], ["recapture", 2, "CAPTURE_SERVER"],
  ["second-invalid", 3, "INVALID_EVALUATION"], ["tamper", 0, "INTEGRITY"], ["parent", 0, "INVALID_PARENT"],
] as const)("improve CLI stops after one round or on %s", async (mode, total, reason) => {
  if (mode === "image") {
    const design = join(root, "artifacts/test");
    const path = join(design, "asset-manifest.json");
    const manifest = JSON.parse(readFileSync(path, "utf8"));
    const png = Buffer.from(captureOutput().shots[0].png, "base64");
    const sha256 = createHash("sha256").update(png).digest("hex");
    manifest.screenshotPath = "screen.png";
    manifest.assets.push({ ...manifest.assets[0], id: "preview", kind: "screenshot", localPath: "screen.png",
      sourcePath: "home/screen.png", width: 1440, height: 900, mimeType: "image/png", sha256, sizeBytes: png.length });
    writeFileSync(path, JSON.stringify(manifest));
    writeFileSync(join(design, "screen.png"), png);
    const staged = await prepareRun({ root, target: "gallery", designDirectory: "artifacts/test", request: "Gallery",
      assetReviews: [ownAsset("html", manifest.assets[0].sha256), ownAsset("preview", sha256)],
      acceptedTokenReport: hash(readFileSync(join(design, "tokens.json"), "utf8")) });
    runId = staged.runId;
    run = staged.directory;
    app = join(run, "work/app");
  }
  await completedGallery();
  if (mode === "parent") writeFileSync(join(app, "src/App.tsx"), "changed after validation");
  const parent = inventory(run);
  const original = inventory(join(root, "gallery"));
  const codex = join(base, process.platform === "win32" ? "codex.exe" : "codex");
  writeFileSync(codex, "", { mode: 0o700 });
  const controller = new AbortController();
  const print = vi.fn();
  const modes: string[] = [];
  const prompts: string[] = [];
  const screenshot = JSON.stringify(captureOutput());
  let captureCount = 0;
  spawn.mockReset().mockImplementation((exe, args: string[], opts) => {
    if (exe === isolation.dockerExecutable) {
      if (args.includes("/opt/capture/run.mjs")) {
        captureCount++;
        return child(mode === "recapture" && captureCount === 3 ? 11 : 0, stream => stream.end(screenshot));
      }
      return child(mode === "regression" && !args.includes("preflight") ? 1 : 0);
    }
    const write = args.includes("workspace-write");
    modes.push(args[args.indexOf("--sandbox") + 1]);
    if (mode === "timeout") {
      const waiting = child("wait", () => {
        waiting.emit("spawn");
        void vi.advanceTimersByTimeAsync(900001);
      });
      waiting.kill.mockImplementation(() => waiting.emit("close", null, "SIGTERM"));
      return waiting;
    }
    const proc = child(write && mode === "implementation" ? 1 : 0, stream => {
      proc.emit("spawn");
      if (write) writeFileSync(join(opts.cwd, "app/src/styles.css"), "body { margin: 1rem }");
      const invalid = mode === "invalid" || (mode === "second-invalid" && modes.length === 3);
      const answer = write ? { substitutions: [] } : {
        scores: { hierarchy: invalid ? 11 : 5, layout: modes.length === 1 ? 3 : 7,
          consistency: 6, originality: 7, responsive: 5, fit: 5 },
        findings: [{ criterion: "layout", problem: "狭い余白",
          instruction: mode === "sensitive" ? "sk-" + "x".repeat(22) : "余白を広げる" }],
      };
      stream.end(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: JSON.stringify(answer) } })
        + '\n{"type":"turn.completed","usage":{"input_tokens":10}}\n');
      if (mode === "cancel") controller.abort();
    });
    proc.stdin.on("data", data => prompts.push(data.toString()));
    return proc;
  });
  if (mode === "timeout") vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const code = await runCli(["improve", "--run", runId, "--model", "writer", "--review-model", "critic",
    "--codex-executable", codex, "--docker-executable", isolation.dockerExecutable,
    "--image-id", isolation.imageId, "--capture-image-id", "sha256:" + "b".repeat(64)],
  { root, print, signal: controller.signal, ask: async message => {
    if (mode === "tamper") {
      const dir = join(root, "runs/improvements");
      const file = readdirSync(dir, { recursive: true, encoding: "utf8" }).find(p => p.endsWith("after-mobile.png"))!;
      writeFileSync(join(dir, file), "tampered");
    }
    if (mode === "refuse" || (mode === "refuse-write" && message.includes("[implement]"))) return "no";
    return message.includes("[review]") ? "review" : "implement";
  } });
  const report = print.mock.calls.at(-1)![0];
  expect(report).toMatchObject({ reason, parentRunId: runId, retainedRunId: runId });
  expect(modes).toEqual(["read-only", "workspace-write", "read-only"].slice(0, total));
  expect(code).toBe(reason === "ROUND_LIMIT" ? 0 : ["DECLINED", "CANCELLED"].includes(reason) ? 130 : 1);
  expect(inventory(run)).toEqual(parent);
  expect(inventory(join(root, "gallery"))).toEqual(original);
  const dir = join(root, report.directory);
  expect(JSON.parse(readFileSync(join(dir, "result.json"), "utf8"))).toEqual(JSON.parse(JSON.stringify(report)));
  if (total < 2 && mode !== "refuse-write") expect(readdirSync(runs)).toEqual([runId]);
  if (mode === "success" || mode === "image") {
    expect(report).toMatchObject({ comparison: mode === "image" ? "image" : "html", delta: { layout: 4 }, status: "completed" });
    expect(report.calls.map((c: {usage: {inputTokens: number}}) => c.usage.inputTokens)).toEqual([10, 10, 10]);
    const childDir = join(runs, report.childRunId);
    expect(readRun(runs, report.childRunId).status).toBe("completed");
    expect(JSON.parse(readFileSync(join(childDir, "input-manifest.json"), "utf8")).parentRunId).toBe(runId);
    expect(readFileSync(join(childDir, "baseline/app/src/App.tsx"))).toEqual(readFileSync(join(app, "src/App.tsx")));
    expect(readFileSync(join(childDir, "changes.patch"), "utf8")).toContain("margin: 1rem");
    expect(captureCount).toBe(4);
    expect(prompts[0]).toContain(mode === "image" ? "Image 3" : "No target screenshot");
    expect(prompts[1]).toContain("余白を広げる");
    expect(prompts[2]).toEqual(prompts[0]);
    const reviews = spawn.mock.calls.filter(([exe, args]) => exe === codex && args.includes("read-only"));
    expect(reviews[0][2].cwd).not.toBe(reviews[1][2].cwd);
    for (const [, args] of reviews) expect(args.filter((a: string) => a === "--image")).toHaveLength(mode === "image" ? 3 : 2);
  }
});

it.each(["displayed", "optional", "missing-file", "copy-only", "wrong-image", "wrong-card", "broken", "hidden", "old-worker"])(
  "reports image placement independently of functional validation (%s)", async mode => {
    const before = inventory(join(root, "gallery"));
    const jpeg = grayscaleJpeg(), sha256 = digest(jpeg);
    const design = join(root, "artifacts/test");
    const html = '<html><img src="photo.jpg"></html>';
    const manifest = JSON.parse(readFileSync(join(design, "asset-manifest.json"), "utf8"));
    Object.assign(manifest.assets[0], { sha256: hash(html), sizeBytes: html.length });
    manifest.assets.push({ ...manifest.assets[0], id: "photo", kind: "image", usage: "img-src", sourcePath: "home/photo.jpg",
      localPath: "assets/photo.jpg", width: 2, height: 1, mimeType: "image/jpeg", sha256, sizeBytes: jpeg.length });
    mkdirSync(join(design, "assets"));
    writeFileSync(join(design, "assets/photo.jpg"), jpeg);
    writeFileSync(join(design, "asset-manifest.json"), JSON.stringify(manifest));
    writeFileSync(join(design, "screen.html"), html);
    const staged = await prepareRun({ root, target: "gallery", designDirectory: "artifacts/test", request: "Gallery",
      assetReviews: [ownAsset("html", hash(html)), { ...ownAsset("photo", sha256),
        requiredPlacement: mode === "optional" ? undefined : "work-01" }],
      acceptedTokenReport: hash(readFileSync(join(design, "tokens.json"), "utf8")) });
    expect(staged.status).toBe("prepared");
    runId = staged.runId;
    start();
    if (!["optional", "missing-file"].includes(mode)) writeFileSync(join(staged.directory, "work/app/src/photo.jpg"), jpeg);
    expect((await validateRun(options())).status).toBe("completed");
    const output = captureOutput();
    const shots = output.shots.map(shot => ({ ...shot, image: ["old-worker", "optional", "copy-only"].includes(mode)
      ? undefined : { loaded: mode !== "broken", visible: mode !== "hidden" || shot.name === "desktop",
        position: mode !== "wrong-card", sha256: mode === "wrong-image" ? hash("different") : sha256 } }));
    spawn.mockReset().mockImplementationOnce(() => child(0, stream => stream.end(JSON.stringify(output))))
      .mockImplementationOnce(() => child(0, stream => stream.end(JSON.stringify({ ...output, shots }))));
    const print = vi.fn();
    const exit = await runCli(["capture", "--run", runId, "--docker-executable", isolation.dockerExecutable,
      "--image-id", isolation.imageId], { root, signal: new AbortController().signal, print });
    const report = print.mock.calls[0][0];
    const expected = mode === "optional" ? "not-required" : mode === "displayed" ? "passed" : "failed";
    expect(exit).toBe(expected === "failed" ? 1 : 0);
    expect(report.status).toBe("captured");
    expect(JSON.parse(readFileSync(join(root, report.directory, "capture.json"), "utf8")).imageValidation.status).toBe(expected);
    expect(state().status).toBe("completed");
    expect(inventory(join(root, "gallery"))).toEqual(before);
  });

it("refuses an unapproved JPEG even if the implementation copied it into src", async () => {
  start();
  writeFileSync(join(app, "src/unknown.jpg"), grayscaleJpeg());
  expect((await validateRun(options())).status).toBe("failed");
  expect(state().result?.validation?.checks.test.reason).toBe("INVALID_PLAN");
  expect(spawn).not.toHaveBeenCalled();
});
