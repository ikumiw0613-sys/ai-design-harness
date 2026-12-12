import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { readCodexEvents } from "../src/providers/codex.ts";

const root = fileURLToPath(new URL("../", import.meta.url));
const timeoutMs = 120_000;
const prompt = "画像と artifacts/codex-probe/sample.html を確認し、それぞれに書かれた識別文字列と画像の図形・色を最終回答で報告してください。最後に「日本語確認」と書いてください。ファイルは変更しないでください。";

export const readEvents = readCodexEvents;

async function hash(path) {
  return createHash("sha256").update(await readFile(path)).digest("hex");
}

async function main() {
  const executable = process.argv[2];
  if (!executable || process.argv.length !== 3 || !isAbsolute(executable)
    || (process.platform === "win32" && !/\.exe$/i.test(executable))) {
    throw new Error("SUPPLY_TRUSTED_ABSOLUTE_EXECUTABLE_PATH");
  }
  const html = join(root, "artifacts", "codex-probe", "sample.html");
  const png = join(root, "artifacts", "codex-probe", "sample.png");
  const before = await Promise.all([hash(html), hash(png)]);
  const child = spawn(executable, ["exec", "--sandbox", "read-only", "--ephemeral", "--color", "never",
    "--json", "--image", png, "-"], { cwd: root, shell: false, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
  // Drain stderr but never print its untrusted contents or potentially sensitive diagnostics.
  child.stderr.resume();
  child.stdin.on("error", () => {});
  child.stdin.end(prompt, "utf8");
  let timer;
  const deadline = new Promise((_done, reject) => {
    timer = setTimeout(() => {
      child.kill();
      child.stdin.destroy();
      child.stdout.destroy();
      child.stderr.destroy();
      reject(new Error("TIMEOUT"));
    }, timeoutMs);
  });
  const exit = new Promise((done, reject) => {
    child.once("error", () => reject(new Error("PROCESS_START_FAILED")));
    child.once("close", (code, signal) => done({ code, signal }));
  });
  try {
    const [events, status] = await Promise.race([Promise.all([readEvents(child.stdout), exit]), deadline]);
    if (status.code !== 0 || status.signal) throw new Error("PROCESS_FAILED");
    if (!events.completed || events.failed) throw new Error("TURN_NOT_COMPLETED");
    if (typeof events.answer !== "string") throw new Error("FINAL_MESSAGE_MISSING");
    const after = await Promise.all([hash(html), hash(png)]);
    const result = {
      turnCompleted: true,
      exitCode: status.code,
      htmlMarker: events.answer.includes("HTML_MARKER_MOON_4826"),
      pngMarker: events.answer.includes("PNG_MARKER_SUN_7319"),
      japaneseText: events.answer.includes("日本語確認"),
      htmlUnchanged: before[0] === after[0],
      pngUnchanged: before[1] === after[1],
    };
    console.log(JSON.stringify(result));
    if (!result.htmlMarker || !result.pngMarker || !result.japaneseText || !result.htmlUnchanged || !result.pngUnchanged) {
      process.exitCode = 1;
    }
  } finally {
    clearTimeout(timer);
    if (child.exitCode === null && child.signalCode === null) child.kill();
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { await main(); } catch (error) {
    const allowed = ["SUPPLY_TRUSTED_ABSOLUTE_EXECUTABLE_PATH", "PROCESS_START_FAILED", "TIMEOUT", "PROCESS_FAILED",
      "TURN_NOT_COMPLETED", "FINAL_MESSAGE_MISSING", "INVALID_JSONL", "INVALID_JSONL_EVENT", "OUTPUT_LIMIT"];
    console.error(JSON.stringify({ status: "failed", reason: allowed.includes(error?.message) ? error.message : "PROBE_FAILED" }));
    process.exitCode = 1;
  }
}
