import { EventEmitter } from "node:events";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { runCli } from "../src/cli.js";
import { runCodex } from "../src/providers/codex.js";
import { createRun, readRun, recordStep, transition } from "../src/pipeline/records.js";

const spawn = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", () => ({ spawn }));
vi.mock("../src/providers/codex.js", async original => ({
  ...await original<typeof import("../src/providers/codex.js")>(), runCodex: vi.fn(),
}));
const codex = vi.mocked(runCodex);
const command = ["design-to-code", "--target", "gallery", "--project-id", "123"];
const generate = [...command, "--prompt", "Design a gallery"];
const reuse = [...command, "--screen-id", "one"];
const node = { id: "one", sourceType: "SCREEN", sourceUri: "screens/one/index.html" };
let base: string, root: string, runs: string, flags: string[], controller: AbortController;
let visible: boolean, pending: boolean, missing: boolean, deny: string, calls: string[];
const print = vi.fn();
const ask = vi.fn(async (text: string) => {
  const word = text.includes("exact ID") ? "one" : text.match(/\[([a-z]+)\] $/)?.[1];
  return word === deny || !word ? "no" : word;
});
const invoke = (argv: string[]) => runCli(argv, { root, ask, print, signal: controller.signal });
const last = () => print.mock.calls.at(-1)?.[0];
const tool = (name: string, required: string[]) => ({ name, inputSchema: { type: "object", required,
  properties: Object.fromEntries(required.map(k => [k, { type: k === "paths" ? "array" : "string" }])) } });

const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
  const { method, id, params } = JSON.parse(String(init.body));
  const reply = (result: object) => Response.json({ jsonrpc: "2.0", id, result });
  if (method === "initialize") return reply({ protocolVersion: "2025-06-18", capabilities: { tools: {} } });
  if (method === "notifications/initialized") return new Response(null, { status: 202 });
  if (method === "tools/list") return reply({ tools: [
    tool("project_list", []), tool("canvas_list", ["projectId"]), tool("file_get", ["projectId", "paths"]),
    tool("conversation_send_message", ["projectId", "text"]),
  ] });
  calls.push(params.name);
  switch (params.name) {
    case "project_list": return reply({ structuredContent: { projects: [{ projectId: "123" }] } });
    case "canvas_list": return reply({ structuredContent: { canvasNodes: visible ? [node] : [] } });
    case "conversation_send_message":
      visible = !pending;
      return reply({ structuredContent: { accepted: true } });
    case "file_get": {
      const path = params.arguments.paths[0];
      const config = path === "theme/tailwind.config.js";
      const content = config ? "module.exports={theme:{colors:{accent:'#123'}}}" :
        '<html><script src="../../theme/tailwind.config.js"></script>' +
        (missing ? '<img src="missing.webp">' : "") + "</html>";
      return reply({ structuredContent: { fileEntries: [{ path, content, mimeType: config ? "text/javascript" : "text/html" }] } });
    }
    default: throw new Error("unexpected call");
  }
});

function fakeDocker(code = 0) {
  const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(),
    stderr: new PassThrough(), kill: vi.fn() });
  child.stdin.resume();
  queueMicrotask(() => child.emit("close", code));
  return child;
}

beforeEach(() => {
  vi.clearAllMocks();
  base = realpathSync(mkdtempSync(join(process.cwd(), ".cli-pipeline-")));
  root = join(base, "root");
  runs = join(root, "runs/codex");
  mkdirSync(join(root, "gallery"), { recursive: true });
  for (const f of ["src", "index.html", "vite.config.ts", "tsconfig.json", "package.json", "pnpm-lock.yaml"]) {
    cpSync(join("examples/gallery", f), join(root, "gallery", f), { recursive: true });
  }
  function fake(name: string) {
    const file = join(base, name + (process.platform === "win32" ? ".exe" : ""));
    writeFileSync(file, "", { mode: 0o700 });
    return file;
  }
  flags = ["--model", "gpt-6.3-astra", "--codex-executable", fake("codex"),
    "--docker-executable", fake("docker"), "--image-id", "sha256:" + "a".repeat(64)];
  visible = true;
  pending = missing = false;
  deny = "";
  calls = [];
  controller = new AbortController();
  vi.stubGlobal("fetch", fetchMock);
  vi.stubEnv("STITCH_API_KEY", "test-only-key");
  spawn.mockImplementation(() => fakeDocker());
  codex.mockImplementation(async options => {
    writeFileSync(join(options.workingDirectory, "app/src/App.tsx"), "updated");
    return { status: "success", exitCode: 0, elapsedMs: 1, answer: "private-answer" };
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  rmSync(base, { recursive: true, force: true });
});

it.each(["generate", "reuse"])("connects %s to offline preflight, one implementation and validation", async mode => {
  visible = mode === "reuse";
  const original = readFileSync(join(root, "gallery/src/App.tsx"));
  expect(await invoke([...(visible ? reuse : generate), ...flags])).toBe(0);
  expect(calls.filter(c => c === "conversation_send_message")).toHaveLength(mode === "generate" ? 1 : 0);
  expect(spawn).toHaveBeenCalledTimes(4);
  expect(spawn.mock.calls[0][1]).toEqual(expect.arrayContaining(["preflight", "--pull=never", "--network=none"]));
  expect(spawn.mock.invocationCallOrder[0]).toBeLessThan(codex.mock.invocationCallOrder[0]);
  expect(codex).toHaveBeenCalledOnce();
  expect(last()).toMatchObject({ status: "completed", downloadedAssets: 2, missingAssets: 1,
    validation: { test: { status: "passed" }, build: { status: "passed" } } });
  expect(readFileSync(join(root, "gallery/src/App.tsx"))).toEqual(original);
  expect(existsSync(join(root, last().patch))).toBe(true);
  expect(JSON.stringify(print.mock.calls)).not.toMatch(/test-only-key|private-answer/);
  expect(await invoke(["status", "--run", last().runId])).toBe(0);
  expect(last().status).toBe("completed");
}, 20000);

it("prepares without Docker, implements once and rejects a second implementation", async () => {
  expect(await invoke([...reuse, "--prepare-only"])).toBe(0);
  expect(last().status).toBe("prepared");
  expect(spawn).not.toHaveBeenCalled();
  expect(codex).not.toHaveBeenCalled();
  const args = ["implement", "--run", last().runId, ...flags];
  const count = fetchMock.mock.calls.length;
  expect(await invoke(args)).toBe(0);
  expect(await invoke(args)).not.toBe(0);
  expect(fetchMock).toHaveBeenCalledTimes(count);
  expect(codex).toHaveBeenCalledOnce();
}, 20000);

it("dry-run, invalid flags and noninteractive requests have no external effects", async () => {
  expect(await invoke([...generate, "--dry-run"])).toBe(0);
  for (const args of [[...command], [...reuse, "--prompt", "both", "--dry-run"], [...generate, "--prepare-only", "--dry-run"],
    [...reuse, "--dry-run", "--model", "-x"], [...reuse, "--dry-run", "--unknown", "sensitive"],
    [...reuse, "--dry-run", "--", "sensitive"], ["status", "--run", "../bad"], [...reuse],
    ["design-to-code", "--target", "../outside", "--project-id", "1", "--prompt", "p", "--dry-run"]]) {
    expect(await invoke(args)).toBe(2);
  }
  expect(await runCli([...reuse, "--prepare-only"], { root, signal: controller.signal, print })).toBe(2);
  expect(ask).not.toHaveBeenCalled();
  expect(JSON.stringify(print.mock.calls)).not.toContain("sensitive");
  expect(fetchMock).not.toHaveBeenCalled();
  expect(spawn).not.toHaveBeenCalled();
  expect(codex).not.toHaveBeenCalled();
  expect(existsSync(runs)).toBe(false);
  expect(existsSync(join(root, "artifacts"))).toBe(false);
});

it.each(["generate", "one", "yes", "verified", "implement"])("stops on refused %s confirmation", async word => {
  visible = false;
  deny = word;
  expect(await invoke([...generate, ...flags])).not.toBe(0);
  if (word === "generate") expect(fetchMock).not.toHaveBeenCalled();
  if (word === "one") expect(calls).not.toContain("file_get");
  expect(spawn).toHaveBeenCalledTimes(word === "implement" ? 1 : 0);
  expect(codex).not.toHaveBeenCalled();
});

it("resumes a pending generation by pipeline ID without replaying the prompt", async () => {
  visible = false;
  pending = true;
  expect(await invoke([...generate, "--prepare-only"])).toBe(3);
  const prior = last().runId;
  expect(last().status).toBe("pending");
  expect(calls).not.toContain("file_get");
  visible = true;
  expect(await invoke([...command, "--resume", prior, "--prepare-only"])).toBe(0);
  expect(last().runId).not.toBe(prior);
  expect(last().status).toBe("prepared");
  expect(calls.filter(c => c === "conversation_send_message")).toHaveLength(1);
  expect(readRun(runs, prior).result?.error?.code).toBe("PENDING");
  expect(codex).not.toHaveBeenCalled();
});

it("stops before token extraction if a required asset is missing", async () => {
  missing = true;
  expect(await invoke([...reuse, ...flags])).toBe(1);
  expect(last().error).toBe("ASSET");
  expect(existsSync(join(root, last().artifacts, "tokens.json"))).toBe(false);
  expect(spawn).not.toHaveBeenCalled();
  expect(codex).not.toHaveBeenCalled();
});

it("does not spend inference quota if Docker cannot run the validation image", async () => {
  spawn.mockImplementationOnce(() => fakeDocker(125));
  expect(await invoke([...reuse, ...flags])).toBe(1);
  expect(last().reason).toBe("ISOLATION_UNAVAILABLE");
  expect(codex).not.toHaveBeenCalled();
  expect(spawn).toHaveBeenCalledOnce();
});

it("does not run validation after Codex fails", async () => {
  codex.mockResolvedValueOnce({ status: "failed", error: "PROCESS_FAILED", elapsedMs: 1, exitCode: 1 });
  expect(await invoke([...reuse, ...flags])).toBe(1);
  expect(last().error).toBe("PROCESS_FAILED");
  expect(spawn).toHaveBeenCalledOnce();
  expect(codex).toHaveBeenCalledOnce();
});

it("propagates validation failure and stops before typecheck", async () => {
  spawn.mockImplementationOnce(() => fakeDocker()).mockImplementationOnce(() => fakeDocker(1));
  expect(await invoke([...reuse, ...flags])).toBe(1);
  expect(last().validation.test.status).toBe("failed");
  expect(spawn).toHaveBeenCalledTimes(2);
});

it("cancels without generating and classifies dead owners without restarting", async () => {
  controller.abort();
  expect(await invoke([...generate, "--prepare-only"])).toBe(130);
  expect(last().status).toBe("cancelled");
  const { runId } = createRun(runs, { mode: "reuse" });
  transition(runs, runId, "created", { status: "fetching" });
  recordStep(runs, runId, { step: "screen", event: "start", elapsedMs: 0 });
  const kill = vi.spyOn(process, "kill").mockReturnValueOnce(true).mockImplementationOnce(() => {
    throw Object.assign(new Error(), { code: "ESRCH" });
  });
  try {
    await invoke(["status", "--run", runId]);
    expect(last().status).toBe("unknown");
    await invoke(["status", "--run", runId]);
    expect(last().status).toBe("interrupted");
  } finally { kill.mockRestore(); }
  expect(await invoke(["implement", "--run", runId, ...flags])).not.toBe(0);
  expect(fetchMock).not.toHaveBeenCalled();
  expect(codex).not.toHaveBeenCalled();
});
