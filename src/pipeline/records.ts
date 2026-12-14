import { randomUUID } from "node:crypto";
import {
  closeSync, existsSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync,
  readFileSync, realpathSync, unlinkSync, writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import {
  ImplementationHeartbeat, Phase, PipelineProgress, PipelineResult, ProgressEvent, RunId, RunRequest, RunStatus, Terminal, ValidationReport,
} from "./schema.js";

function check(ok: unknown): asserts ok {
  if (!ok) throw new Error("INVALID_RUN_RECORD");
}

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  check(result.success);
  return result.data;
}

function decode(text: string): unknown {
  try { return JSON.parse(text); }
  catch { throw new Error("INVALID_RUN_RECORD"); }
}

// root is the trusted, existing directory for runs. Never follow a run symlink.
function directory(root: string, id: string) {
  const path = join(realpathSync(root), parse(RunId, id));
  check(lstatSync(path).isDirectory() && realpathSync(path) === path);
  return path;
}

function read(file: string) {
  const stat = lstatSync(file);
  check(stat.isFile() && stat.nlink === 1 && stat.size <= 4 * 1024 * 1024);
  return readFileSync(file, "utf8");
}

function write(file: string, value: unknown, append = false) {
  const line = JSON.stringify(value) + "\n";
  check(Buffer.byteLength(line) <= 4 * 1024 * 1024);
  const fd = openSync(file, append ? "a" : "wx", 0o600);
  try {
    writeFileSync(fd, line);
    fsyncSync(fd);
  } finally { closeSync(fd); }
}

type Request = Omit<RunRequest, "runId" | "startedAt">;
export function createRun(root: string, input: Request): RunRequest {
  const request = parse(RunRequest, { ...input, runId: randomUUID(), startedAt: new Date().toISOString() });
  const dir = join(realpathSync(root), request.runId);
  mkdirSync(dir, { mode: 0o700 });
  write(join(dir, "request.json"), request);
  closeSync(openSync(join(dir, "progress.jsonl"), "wx", 0o600));
  return request;
}

// Only transitions close a phase. Heartbeats never advance the state.
function nextStates(request: RunRequest, events: ProgressEvent[]): RunStatus[] {
  const last = events.at(-1);
  const status = last?.status ?? "created";
  if (Terminal.safeParse(status).success) return [];
  const next: Record<Phase, RunStatus> = {
    created: request.mode === "generate" ? "awaiting-confirmation" : "fetching",
    "awaiting-confirmation": last?.phase === "created" ? "fetching" : "implementing",
    fetching: "verifying", verifying: "prepared", prepared: "awaiting-confirmation",
    implementing: "validating", validating: "completed",
  };
  return [next[parse(Phase, status)], "failed", "cancelled", "interrupted"];
}

export function readRun(root: string, id: string) {
  const dir = directory(root, id);
  const request = parse(RunRequest, decode(read(join(dir, "request.json"))));
  check(request.runId === id);
  const events: ProgressEvent[] = [];
  const steps: z.infer<typeof PipelineProgress>[] = [];
  const heartbeats: z.infer<typeof ImplementationHeartbeat>[] = [];
  let status: RunStatus = "created";
  let since = request.startedAt;
  const text = read(join(dir, "progress.jsonl"));
  if (text) {
    check(text.endsWith("\n"));
    for (const line of text.slice(0, -1).split("\n")) {
      const data = decode(line);
      if (data && typeof data === "object" && "kind" in data) {
        if (data.kind === "pipeline") {
          const entry = parse(PipelineProgress, data);
          check(entry.runId === id);
          steps.push(entry);
          continue;
        }
        const beat = parse(ImplementationHeartbeat, data);
        check(status === "implementing" && beat.runId === id && beat.at >= since
          && beat.elapsedMs >= (heartbeats.at(-1)?.elapsedMs ?? 0));
        heartbeats.push(beat);
        continue;
      }
      const event = parse(ProgressEvent, data);
      check(event.runId === id && event.phase === status && event.startedAt === since
        && nextStates(request, events).includes(event.status));
      events.push(event);
      status = event.status;
      since = event.finishedAt;
    }
  }
  // A truncated journal must never authorize a second implementation.
  check(existsSync(join(dir, ".implementation-started")) === events.some(e => e.status === "implementing"));
  check(!existsSync(join(dir, ".result.pending")));
  const file = join(dir, "result.json");
  let result: PipelineResult | undefined;
  if (existsSync(file)) {
    result = parse(PipelineResult, decode(read(file)));
    check(result.runId === id && result.status === status && result.startedAt === request.startedAt
      && result.finishedAt === since && result.error?.code === events.at(-1)?.error?.code
      && result.error?.phase === events.at(-1)?.error?.phase
      && (!request.requestedModel || request.requestedModel === result.requestedModel));
  }
  check(!!result === Terminal.safeParse(status).success);
  return { request, events, heartbeats, steps, status, since, result };
}

export function recordStep(root: string, id: string,
  entry: Omit<z.infer<typeof PipelineProgress>, "runId" | "pid" | "at" | "kind">) {
  const file = join(directory(root, id), "progress.jsonl");
  const stat = lstatSync(file);
  check(stat.isFile() && stat.nlink === 1 && stat.size < 4 * 1024 * 1024);
  write(file, parse(PipelineProgress, {
    ...entry, runId: id, pid: process.pid, at: new Date().toISOString(), kind: "pipeline",
  }), true);
}

export function recordElapsed(root: string, id: string, elapsedMs: number) {
  const file = join(directory(root, id), "progress.jsonl");
  const stat = lstatSync(file);
  check(stat.isFile() && stat.nlink === 1 && stat.size < 4 * 1024 * 1024);
  write(file, parse(ImplementationHeartbeat, {
    kind: "elapsed", runId: id, phase: "implementing", at: new Date().toISOString(), elapsedMs,
  }), true);
}

type Summary = Omit<PipelineResult, "runId" | "status" | "startedAt" | "finishedAt" | "elapsedMs">;

// Both entry points require evidence, even when a caller skips beginValidation.
function verifiedImplementation(dir: string, request: RunRequest, events: ProgressEvent[]) {
  const implementation = events.at(-1)?.implementation;
  const start = events.at(-2);
  const anchor = events.find(event => event.status === "prepared")?.inputManifestSha256;
  if (!anchor || !implementation || implementation.exitCode !== 0 || implementation.error || implementation.integrityError
    || implementation.termination !== "confirmed" || start?.launch?.requestedModel !== implementation.requestedModel
    || (request.requestedModel && request.requestedModel !== implementation.requestedModel)) {
    throw new Error("IMPLEMENTATION_NOT_VERIFIED");
  }
  check(isDeepStrictEqual(decode(read(join(dir, ".implementation-started"))),
    { runId: request.runId, startedAt: start.finishedAt, launch: start.launch }));
  return { anchor, implementation };
}

export function beginValidation(root: string, id: string) {
  const dir = directory(root, id);
  const state = readRun(root, id);
  check(state.status === "validating" && !existsSync(join(dir, "validation.json")) && !existsSync(join(dir, "changes.patch")));
  const { anchor, implementation } = verifiedImplementation(dir, state.request, state.events);
  const startedAt = new Date().toISOString();
  write(join(dir, ".validation-started"), { runId: id, startedAt });
  return { dir, anchor, implementation, startedAt };
}

export function saveValidation(root: string, report: ValidationReport) {
  write(join(directory(root, report.runId), "validation.json"), parse(ValidationReport, report));
}

type Transition = { status: Phase; inputManifestSha256?: string } | ({ status: PipelineResult["status"] } & Summary);

export function transition(root: string, id: string, expected: Phase, change: Transition,
  details: Pick<ProgressEvent, "launch" | "implementation"> = {}) {
  const dir = directory(root, id);
  const lock = join(dir, ".transition.lock");
  closeSync(openSync(lock, "wx", 0o600));
  try {
    const { request, status, since, events } = readRun(root, id);
    check(status === expected && nextStates(request, events).includes(change.status));
    const finishedAt = new Date().toISOString();
    const terminal = Terminal.safeParse(change.status).success;
    const result = terminal ? parse(PipelineResult, {
      requestedModel: request.requestedModel, ...change, runId: id, startedAt: request.startedAt,
      finishedAt, elapsedMs: Date.parse(finishedAt) - Date.parse(request.startedAt),
    }) : undefined;
    if (result) check(!request.requestedModel || request.requestedModel === result.requestedModel);
    if (result?.status === "completed") {
      const { implementation } = verifiedImplementation(dir, request, events);
      // PipelineResult validates the report's runId and six checks when present.
      // Require it only on write so older terminal records remain readable.
      check(result.requestedModel === implementation.requestedModel && result.validation);
      check(JSON.stringify(result.validation) === read(join(dir, "validation.json")).trim());
      const paths = result.validation.changes.map(change => change.path);
      check(new Set(paths).size === paths.length && isDeepStrictEqual(result.changedFiles, paths));
    }
    const event = parse(ProgressEvent, {
      launch: details.launch, implementation: details.implementation,
      inputManifestSha256: change.status === "prepared" ? change.inputManifestSha256 : undefined,
      runId: id, phase: status, startedAt: since, finishedAt, status: change.status, error: result?.error,
    });
    // Publish a fully flushed file without rename's overwrite semantics. A crash
    // between journal and publication leaves an inconsistent run, never reusable.
    const pending = join(dir, ".result.pending");
    if (result) write(pending, result);
    if (change.status === "implementing") write(join(dir, ".implementation-started"),
      { runId: id, startedAt: finishedAt, launch: event.launch });
    write(join(dir, "progress.jsonl"), event, true);
    if (result) {
      linkSync(pending, join(dir, "result.json"));
      unlinkSync(pending);
    }
    return event;
  } finally { unlinkSync(lock); }
}
