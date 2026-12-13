// Manual, interactive Phase 3-A only. Never accept or forward execution options.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";

if (process.argv.length !== 2 || !process.stdin.isTTY || !process.stderr.isTTY) {
  console.error("対話端末で引数なしの node test/manual/st011-prepare.mjs を実行してください。");
  process.exit(2);
}

const root = realpathSync(fileURLToPath(new URL("../../", import.meta.url)));
const target = "examples/gallery";
const projectId = "3011";
const screenId = "local-mock-st011";
const sourceUri = "screens/" + screenId + "/index.html";
const content = readFileSync(new URL("../fixtures/st011-gallery/screen.html", import.meta.url), "utf8");
const sha256 = createHash("sha256").update(content).digest("hex");
const calls = [];

// Reuse the read-only part of test/pipeline-cli.test.ts's private fetchMock.
// No Vitest hooks, generation, remote fallback, or paths supplied by the caller.
const tool = (name, required) => ({ name, inputSchema: { type: "object", required,
  properties: Object.fromEntries(required.map(k => [k, { type: k === "paths" ? "array" : "string" }])) } });

async function fetchMock(url, init) {
  assert.equal(url, "https://stitch.googleapis.com/mcp/v2");
  assert.equal(init.method, "POST");
  const { method, id, params } = JSON.parse(String(init.body));
  const reply = result => Response.json({ jsonrpc: "2.0", id, result });
  if (method === "initialize") return reply({ protocolVersion: "2025-06-18", capabilities: { tools: {} } });
  if (method === "notifications/initialized") return new Response(null, { status: 202 });
  if (method === "tools/list") return reply({ tools: [
    tool("project_list", []), tool("canvas_list", ["projectId"]), tool("file_get", ["projectId", "paths"]),
  ] });
  assert.equal(method, "tools/call");
  calls.push(params.name);
  if (params.name === "project_list") return reply({ structuredContent: { projects: [{ projectId }] } });
  assert.equal(params.arguments.projectId, projectId);
  if (params.name === "canvas_list") return reply({ structuredContent: {
    canvasNodes: [{ id: screenId, sourceType: "SCREEN", sourceUri }],
  } });
  assert.equal(params.name, "file_get");
  assert.deepEqual(params.arguments.paths, [sourceUri]);
  return reply({ structuredContent: { fileEntries: [{ path: sourceUri, mimeType: "text/html", content }] } });
}

// The adapter requires a nonempty value even for a local transport.
process.env.STITCH_API_KEY = randomUUID();
globalThis.fetch = fetchMock;
const { runCli } = await import("../../dist/cli.js");
const { appSnapshot, verifyInputs } = await import("../../dist/pipeline/stage.js");
const { readRun } = await import("../../dist/pipeline/records.js");
const inventory = () => [...appSnapshot(root, target)].map(([path, f]) => [path, f.sha256]);
const before = inventory();
const controller = new AbortController();
const terminal = createInterface({ input: process.stdin, output: process.stderr });
terminal.on("SIGINT", () => controller.abort());
terminal.on("close", () => controller.abort());

async function ask(message) {
  const answer = (await terminal.question(message, { signal: controller.signal })).trim();
  // The origin is known. Do not let a different attribution enter a prepared run.
  if (message.startsWith("【出所】") && !/^(ai|unknown)\s+(html|all)$/.test(answer) && answer !== "cancel") {
    console.error("このHTMLはAI生成です。出所と異なる記録を避けるため中止します。");
    return "cancel";
  }
  if (message.startsWith("【AI生成】") && !/^(OpenAI-Codex|unknown)(\s|$)/.test(answer) && answer !== "cancel") {
    console.error("生成元は OpenAI-Codex です。異なる生成元では記録できません。");
    return "cancel";
  }
  return answer;
}

console.error("ST-011 Phase 3-A / Stitch 通信はローカルモックです。生成元は OpenAI-Codex (ai)。");
console.error("作品名・作者名は既存 Gallery 由来です。規約・許諾は未確認です。不明なら unknown、中止は cancel。");
console.error("SVG は HTML 内に残ります。個別ファイル、スクリーンショット、Tailwind 設定はありません。");
let result;
try {
  process.exitCode = await runCli(["design-to-code", "--target", target, "--project-id", projectId,
    "--screen-id", screenId, "--prepare-only"], {
    root, signal: controller.signal, ask,
    print(message) {
      result = message;
      console.log(JSON.stringify({ mock: screenId, ...message }));
    },
  });
} finally {
  terminal.close();
  assert.deepEqual(inventory(), before, "Gallery changed");
  console.log(JSON.stringify({ mock: screenId, sha256, calls, galleryUnchanged: true }));
}

if (process.exitCode === 0) {
  assert.equal(result.status, "prepared");
  const { runId } = result;
  const runs = join(root, "runs/codex");
  const record = readRun(runs, runId);
  assert.equal(record.status, "prepared");
  assert(!record.events.some(event => event.launch || event.implementation));
  const manifest = verifyInputs(root, runId);
  const review = manifest.assetReviews.find(r => r.id === "html");
  assert.equal(review.origin, "ai");
  assert.equal(review.generator, "OpenAI-Codex");
  assert.equal(review.sha256, sha256);
  assert.equal(review.decision, "use");
  for (const path of ["design/screen.html", "work/reference/screen.html"]) {
    assert(manifest.files.some(f => f.path === path && f.sha256 === sha256));
  }
  assert(manifest.files.some(f => f.path === "prompt.txt" && f.sizeBytes > 0));
  console.log(JSON.stringify({ mock: screenId, runId, verified: "prepared" }));
}
