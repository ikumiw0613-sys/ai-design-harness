import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import { accessSync, constants, mkdirSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { basename, isAbsolute, join, relative } from "node:path";
import { isUtf8 } from "node:buffer";
import { beginValidation, saveValidation, transition } from "./records.js";
import { appSnapshot, validationAssets, verifyInputs } from "./stage.js";
import type { FileChange, InputManifest, ValidationCheck, ValidationReport } from "./schema.js";

type Snapshot = ReturnType<typeof appSnapshot>;
type Reason = NonNullable<ValidationCheck["reason"]>;
const steps = ["test", "typecheck", "build"] as const;
type Step = typeof steps[number];
const notRun = (reason: Reason): ValidationCheck => ({ status: "not-run", reason, elapsedMs: 0, exitCode: null });
const elapsed = (start: number) => Math.round(performance.now() - start);

// One bounded unified hunk, trimming identical prefix and suffix lines.
// Preserve missing final newlines; never treat paths or file contents as commands.
function hunk(before: string, after: string) {
  const lines = (text: string) => text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  const a = lines(before), b = lines(after);
  let start = 0, end = 0;
  while (start < Math.min(a.length, b.length) && a[start] === b[start]) start++;
  while (end < Math.min(a.length, b.length) - start && a[a.length - end - 1] === b[b.length - end - 1]) end++;
  const left = a.slice(start, a.length - end), right = b.slice(start, b.length - end);
  if (!left.length && !right.length) return "";
  const leading = a.slice(Math.max(0, start - 3), start);
  const trailing = a.slice(a.length - end, a.length - end + 3);
  const range = (n: number) => {
    const length = leading.length + n + trailing.length;
    return (length ? start - leading.length + 1 : 0) + "," + length;
  };
  const emit = (prefix: string, values: string[]) => values.map(v => prefix + v +
    (v.endsWith("\n") ? "" : "\n\\ No newline at end of file\n")).join("");
  return "@@ -" + range(left.length) + " +" + range(right.length) + " @@\n"
    + emit(" ", leading) + emit("-", left) + emit("+", right) + emit(" ", trailing);
}

function diff(before: Snapshot, after: Snapshot) {
  const changes: FileChange[] = [];
  let patch = "", bytes = 0, limited = false;
  for (const path of [...new Set([...before.keys(), ...after.keys()])].sort()) {
    const a = before.get(path), b = after.get(path);
    if (a?.sha256 === b?.sha256) continue;
    if (changes.length >= 512) { limited = true; break; }
    const change: FileChange = {
      path, kind: !a ? "added" : !b ? "deleted" : "modified",
      before: a?.sha256 ?? null, after: b?.sha256 ?? null, patch: "text",
    };
    changes.push(change);
    const header = "diff --git a/" + path + " b/" + path + "\n";
    let content = "";
    if (a?.sensitive || b?.sensitive) change.patch = "redacted";
    else if (/\.(png|gif|jpe?g|webp|ico|woff2?)$/i.test(path)
      || [a, b].some(f => f && (f.bytes.includes(0) || !isUtf8(f.bytes)))) change.patch = "binary";
    else if ((a?.bytes.length ?? 0) + (b?.bytes.length ?? 0) > 256 * 1024) change.patch = "size-limit";
    else {
      content = (!a ? "new file mode 100644\n" : !b ? "deleted file mode 100644\n" : "") +
        "--- " + (a ? "a/" + path : "/dev/null") + "\n+++ " + (b ? "b/" + path : "/dev/null") + "\n" +
        hunk(a?.bytes.toString() ?? "", b?.bytes.toString() ?? "");
      if (bytes + Buffer.byteLength(header + content) > 1024 * 1024) change.patch = "size-limit";
    }
    if (change.patch === "size-limit") limited = true;
    if (change.patch !== "text") content = "# omitted: " + change.patch + "\n";
    const size = Buffer.byteLength(header + content);
    if (bytes + size <= 1024 * 1024) { patch += header + content; bytes += size; }
    else limited = true;
  }
  return { patch, changes, limited };
}

// creative-gallery-v1 is bound in the prepared input manifest. No npm scripts,
// local node_modules, arbitrary commands, or environment overrides are accepted.
const tools = {
  test: ["vitest/vitest.mjs", "run", "src/App.check.tsx", "--reporter=json", "--outputFile=/tmp/tests.json"],
  typecheck: ["typescript/bin/tsc", "--noEmit"],
  build: ["vite/bin/vite.js", "build"],
};
function galleryPlan(manifest: InputManifest, files: Snapshot) {
  if (manifest.validationPlan !== "creative-gallery-v1" || [...files.values()].some(f => f.sensitive)) return false;
  for (const entry of manifest.files) {
    if (entry.role === "protected" && entry.path.startsWith("work/app/")
      && files.get(entry.path.slice(9))?.sha256 !== entry.sha256) return false;
  }
  for (const path of ["src/App.check.tsx", "src/data.ts", "package.json", "pnpm-lock.yaml", "tsconfig.json", "vite.config.ts"]) {
    if (!files.has(path) || !manifest.files.some(f => f.role === "protected" && f.path === "work/app/" + path
      && f.sha256 === files.get(path)?.sha256)) return false;
  }
  try {
    const pkg = JSON.parse(files.get("package.json")!.bytes.toString());
    return pkg.name === "creative-gallery" && pkg.scripts?.test === "vitest run"
      && pkg.scripts.typecheck === "tsc --noEmit" && pkg.scripts.build === "tsc --noEmit && vite build";
  } catch { return false; }
}

// Runs ONLY inside the trusted, pre-provisioned Linux image. The host sends
// the checked inventory over stdin, never a host bind mount or Docker socket.
// Image contract: /usr/local/bin/node, /opt/gallery/{node_modules,pnpm-lock.yaml}.
const bootstrap = String.raw`
const fs = require("node:fs"), path = require("node:path");
const files = JSON.parse(fs.readFileSync(0, "utf8"));
for (const [name, content] of files) {
  if (path.resolve(name) !== process.cwd() + "/" + name) process.exit(125);
  fs.mkdirSync(path.dirname(name), {recursive:true});
  fs.writeFileSync(name, Buffer.from(content,"base64"), {flag:"wx"});
}
if (!fs.readFileSync("pnpm-lock.yaml").equals(fs.readFileSync("../pnpm-lock.yaml"))) process.exit(125);
fs.mkdirSync("node_modules");
const args = process.argv.slice(1);
if (args[0] === "preflight") {
  for (const tool of args.slice(1)) fs.accessSync(tool, fs.constants.R_OK);
  process.exit(process.versions.node.split(".")[0] === "24" ? 0 : 125);
}
const child = require("node:child_process").spawnSync(process.execPath, args, {
  shell:false, stdio:["ignore","inherit","inherit"], timeout:175000, killSignal:"SIGKILL",
  env:{PATH:"/usr/local/bin:/usr/bin:/bin",HOME:"/tmp",CI:"1"}
});
if (child.error?.code === "ETIMEDOUT") process.exit(124);
if (child.status !== 0) process.exit(child.status ?? 1);
if (args[1] === "run") {
  const report = JSON.parse(fs.readFileSync("/tmp/tests.json","utf8"));
  if (report.success !== true || !Number.isInteger(report.numPassedTests) || report.numPassedTests < 7
    || report.numTotalTests !== report.numPassedTests) process.exit(1);
}
if (args[1] === "build" && !fs.existsSync("dist/index.html")) process.exit(1);
`;

export type Isolation = { dockerExecutable: string; imageId: string };
type Options = { root: string; runId: string; isolation?: Isolation; signal?: AbortSignal };

function docker(root: string, dir: string, isolation?: Isolation, preflight = false) {
  if (!isolation || !isAbsolute(isolation.dockerExecutable) || !/^sha256:[a-f0-9]{64}$/.test(isolation.imageId)) return;
  try {
    const exe = realpathSync(isolation.dockerExecutable);
    const rel = relative(root, exe);
    if ((!isAbsolute(rel) && !/^\.\.[\\/]/.test(rel)) || !statSync(exe).isFile()
      || basename(exe).toLowerCase() !== (process.platform === "win32" ? "docker.exe" : "docker")) return;
    accessSync(exe, constants.X_OK);
    const cwd = join(dir, preflight ? ".preflight-cli" : ".validation-cli");
    mkdirSync(cwd, { mode: 0o700 });
    const host = process.platform === "win32" ? "npipe:////./pipe/docker_engine" : "unix:///var/run/docker.sock";
    const env = process.platform === "win32" ? { SystemRoot: process.env.SystemRoot } : {};
    return { exe, cwd, env, prefix: ["--config", cwd, "--host", host], image: isolation.imageId };
  } catch { return; }
}

function execute(runtime: NonNullable<ReturnType<typeof docker>>, step: Step | "preflight", payload: string, signal?: AbortSignal) {
  return new Promise<ValidationCheck>(resolve => {
    const name = "gallery-" + randomUUID();
    const { exe, prefix, image, cwd, env } = runtime;
    const args = [...prefix, "run", "--rm", "--name", name, "--pull=never", "--network=none", "--read-only",
      "--cap-drop=ALL", "--security-opt=no-new-privileges", "--user=10001:10001", "--pids-limit=128",
      "--memory=1g", "--cpus=2", "--log-driver=none", "--tmpfs=/tmp:rw,nosuid,nodev,size=128m,mode=1777",
      "--tmpfs=/opt/gallery/app:rw,nosuid,nodev,size=256m,mode=1777", "--workdir=/opt/gallery/app",
      "--entrypoint=/usr/local/bin/node", "-i", image, "-e", bootstrap,
      ...(step === "preflight"
        ? ["preflight", ...steps.map(key => "/opt/gallery/node_modules/" + tools[key][0])]
        : ["/opt/gallery/node_modules/" + tools[step][0], ...tools[step].slice(1)])];
    const start = performance.now();
    let child: ChildProcessWithoutNullStreams;
    try { child = spawn(exe, args, { cwd, env, shell: false, windowsHide: true, stdio: "pipe" }); }
    catch { resolve(notRun("ISOLATION_UNAVAILABLE")); return; }
    let stopped: Reason | undefined, bytes = 0;
    const stop = (reason: Reason) => {
      if (stopped) return;
      stopped = reason;
      try { child.kill("SIGKILL"); } catch { /* best effort */ }
      try {
        spawn(exe, [...prefix, "kill", name], { cwd, env, shell: false, windowsHide: true,
          stdio: "ignore", timeout: 5000 }).on("error", () => {});
      } catch { /* the container may already have exited */ }
      finish(null);
    };
    const cancel = () => stop("CANCELLED");
    const timer = setTimeout(() => stop("TIMEOUT"), 180000);
    function finish(exitCode: number | null) {
      clearTimeout(timer);
      signal?.removeEventListener("abort", cancel);
      const reason = stopped ?? (exitCode === 0 ? undefined : exitCode === 124 ? "TIMEOUT"
        : exitCode !== null && [125, 126, 127].includes(exitCode) ? "ISOLATION_UNAVAILABLE" : "PROCESS_FAILED");
      resolve({ elapsedMs: elapsed(start), exitCode, reason, status: !reason ? "passed"
        : reason === "CANCELLED" ? "cancelled" : reason === "ISOLATION_UNAVAILABLE" ? "not-run" : "failed" });
    }
    child.once("error", () => { stopped = "ISOLATION_UNAVAILABLE"; finish(null); });
    child.once("close", finish);
    for (const stream of [child.stdout, child.stderr]) {
      stream.on("data", (chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes > 1024 * 1024) stop("OUTPUT_LIMIT");
      });
      stream.on("error", () => stop("PROCESS_FAILED"));
    }
    child.stdin.on("error", () => { /* exit status is authoritative */ });
    signal?.addEventListener("abort", cancel, { once: true });
    if (signal?.aborted) cancel();
    else child.stdin.end(payload);
  });
}

// Exercise the same isolated runtime before spending inference quota. Send only
// the lockfile, never app code, to this offline probe.
export async function preflightValidation({ root, runId, isolation, signal }: Options) {
  const manifest = verifyInputs(root, runId);
  const dir = join(root, "runs/codex", runId);
  const files = appSnapshot(dir, "work/app");
  if (!galleryPlan(manifest, files)) return notRun("INVALID_PLAN");
  const runtime = docker(root, dir, isolation, true);
  if (!runtime) return notRun("ISOLATION_UNAVAILABLE");
  if (signal?.aborted) return notRun("CANCELLED");
  const lock = files.get("pnpm-lock.yaml")!;
  return execute(runtime, "preflight", JSON.stringify([["pnpm-lock.yaml", lock.bytes.toString("base64")]]), signal);
}

// Only consume an ST-008 success. The exclusive claim survives interruption.
export async function validateRun({ root, runId, isolation, signal }: Options) {
  const workspace = realpathSync(root);
  const runs = join(workspace, "runs", "codex");
  if (realpathSync(runs) !== runs) throw new Error("INVALID_RUN_ROOT");
  const { dir, anchor, startedAt, implementation } = beginValidation(runs, runId);
  const checks: ValidationReport["checks"] = {
    original: notRun("INTEGRITY"), protected: notRun("INTEGRITY"), diff: notRun("INTEGRITY"),
    test: notRun("PREVIOUS_FAILURE"), typecheck: notRun("PREVIOUS_FAILURE"), build: notRun("PREVIOUS_FAILURE"),
  };
  let totals = { downloadedAssets: 0, missingAssets: 0 };
  function integrity(scope: "original" | "protected") {
    const start = performance.now();
    try {
      const manifest = verifyInputs(workspace, runId, "after", anchor, scope);
      checks[scope] = { status: "passed", elapsedMs: checks[scope].elapsedMs + elapsed(start), exitCode: null };
      return manifest;
    } catch {
      checks[scope] = { status: "failed", reason: "INTEGRITY", elapsedMs: elapsed(start), exitCode: null };
    }
  }
  const initial = integrity("original");
  const manifest = integrity("protected");
  let changes: FileChange[] = [];
  let snapshot: Snapshot | undefined;
  let patch = "";
  const start = performance.now();
  try {
    const baseline = appSnapshot(dir, "baseline/app");
    snapshot = appSnapshot(dir, "work/app");
    const comparison = diff(baseline, snapshot);
    changes = comparison.changes;
    patch = comparison.patch;
    checks.diff = { status: comparison.limited ? "failed" : "passed", elapsedMs: elapsed(start), exitCode: null,
      reason: comparison.limited ? "DIFF_LIMIT" : undefined };
  } catch {
    checks.diff = { status: "failed", reason: "DIFF_LIMIT", elapsedMs: elapsed(start), exitCode: null };
  }
  try {
    writeFileSync(join(dir, "changes.patch"), patch, { flag: "wx", mode: 0o600 });
  } catch { checks.diff = { ...checks.diff, status: "failed", reason: "SAVE" }; }

  try { totals = validationAssets(dir); }
  catch { checks.protected = { ...checks.protected, status: "failed", reason: "INTEGRITY" }; }

  if (!initial || !manifest || !snapshot || checks.protected.status !== "passed" || checks.diff.status !== "passed") {
    checks.test = notRun(checks.diff.reason ?? "INTEGRITY");
  } else if (!galleryPlan(manifest, snapshot)) {
    checks.test = notRun("INVALID_PLAN");
  } else if (signal?.aborted) {
    checks.test = notRun("CANCELLED");
  } else {
    const runtime = docker(workspace, dir, isolation);
    if (!runtime) checks.test = notRun("ISOLATION_UNAVAILABLE");
    else {
      // Freeze one bounded snapshot. Each step gets a fresh disposable filesystem.
      const payload = JSON.stringify([...snapshot].map(([path, file]) => [path, file.bytes.toString("base64")]));
      for (const step of steps) {
        checks[step] = signal?.aborted ? notRun("CANCELLED") : await execute(runtime, step, payload, signal);
        const original = integrity("original");
        const protectedInputs = integrity("protected");
        if (!original || !protectedInputs || checks[step].status !== "passed") break;
      }
      try {
        const current = appSnapshot(dir, "work/app");
        if (current.size !== snapshot.size || [...current].some(([name, f]) => snapshot?.get(name)?.sha256 !== f.sha256)) {
          throw new Error("WORK_CHANGED");
        }
      } catch { checks.diff = { ...checks.diff, status: "failed", reason: "INTEGRITY" }; }
    }
  }

  const validation = { runId, startedAt, finishedAt: new Date().toISOString(), checks, changes };
  const { requestedModel, actualModel, usage } = implementation;
  const result = { ...totals, requestedModel, actualModel, usage, changedFiles: changes.map(c => c.path), validation };
  const failure = Object.values(checks).find(c => c.status !== "passed");
  try { saveValidation(runs, validation); }
  catch {
    return transition(runs, runId, "validating", { ...result, status: "failed", error: { phase: "validating", code: "SAVE" } });
  }
  if (failure?.reason === "CANCELLED" || (!failure && signal?.aborted)) {
    return transition(runs, runId, "validating", { ...result, status: "cancelled" });
  }
  if (failure) {
    const code = failure.reason === "INTEGRITY" || failure.reason === "TIMEOUT" || failure.reason === "SAVE"
      ? failure.reason : "VALIDATION";
    return transition(runs, runId, "validating", { ...result, status: "failed", error: { phase: "validating", code } });
  }
  return transition(runs, runId, "validating", { ...result, status: "completed" });
}
