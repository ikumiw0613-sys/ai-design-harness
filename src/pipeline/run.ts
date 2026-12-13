import { createHash } from "node:crypto";
import { accessSync, constants, existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, isAbsolute, join, relative } from "node:path";
import { z } from "zod";
import { acquireScreen } from "./screen.js";
import { collectAssets } from "./assets.js";
import { extractDesignTokens } from "./tokens.js";
import { checkTarget, directory, prepareRun, StageError, validationAssets } from "./stage.js";
import { implementRun } from "./implement.js";
import { preflightValidation, validateRun } from "./validate.js";
import { createRun, readRun, recordStep, transition } from "./records.js";
import { DesignBundle, ImplementationOptions, RunId, type AssetManifest, type PhaseError, type PipelineStep } from "./schema.js";

export type PipelineIO = {
  root: string;
  signal: AbortSignal;
  print: (message: object) => void;
  ask?: (message: string) => Promise<string>;
};
type CommandName = "design-to-code" | "implement" | "status";
const execution = z.strictObject({
  model: ImplementationOptions.shape.requestedModel,
  codexExecutable: z.string().min(1), dockerExecutable: z.string().min(1),
  imageId: z.string().regex(/^sha256:[a-f0-9]{64}$/),
});
const design = execution.partial().extend({
  target: z.string().min(1), projectId: DesignBundle.shape.projectId,
  prompt: z.string().trim().min(1).max(8000).optional(), screenId: DesignBundle.shape.screenId.optional(),
  resume: RunId.optional(), prepareOnly: z.boolean().optional(), dryRun: z.boolean().optional(),
}).refine(o => [o.prompt, o.screenId, o.resume].filter(Boolean).length === 1 && !(o.dryRun && o.prepareOnly));
const idOnly = z.strictObject({ run: RunId });
const sha = (s: string | Buffer) => createHash("sha256").update(s).digest("hex");
const fallback = "Recreate the selected Stitch design and preserve all existing functionality and data.";

function executable(root: string, path: string, name: string) {
  if (!isAbsolute(path)) throw new Error("INVALID_PATH");
  const file = realpathSync(path);
  const rel = relative(root, file);
  if ((!isAbsolute(rel) && !/^\.\.[\\/]/.test(rel)) || !statSync(file).isFile()
    || basename(file).toLowerCase() !== name + (process.platform === "win32" ? ".exe" : "")) throw new Error("INVALID_PATH");
  accessSync(file, constants.X_OK);
  return file;
}

function summary(root: string, id: string) {
  const runs = directory(root, "runs/codex");
  const state = readRun(runs, id);
  const { request, result, steps } = state;
  const last = steps.at(-1);
  let status: string = state.status;
  if (result?.error?.code === "PENDING") status = "pending";
  if (!result && state.status !== "prepared") {
    // Liveness of a PID alone cannot establish identity. Never offer takeover.
    status = "unknown";
    if (last) {
      try { process.kill(last.pid, 0); }
      catch (error) { if ((error as NodeJS.ErrnoException).code === "ESRCH") status = "interrupted"; }
    }
  }
  const path = "runs/codex/" + id;
  const artifact = steps.find(s => s.artifact)?.artifact;
  const launch = state.events.find(e => e.launch)?.launch;
  let totals;
  if (!result && state.status === "prepared") totals = validationAssets(join(runs, id));
  return { runId: id, status, phase: result?.error?.phase ?? state.status, step: result?.error?.step ?? last?.step,
    elapsedMs: result?.elapsedMs ?? Math.max(0, Date.parse(state.status === "prepared" ? state.since : last?.at ?? state.since)
      - Date.parse(request.startedAt)),
    requestedModel: result?.requestedModel ?? launch?.requestedModel ?? request.requestedModel,
    error: result?.error?.code, reason: result?.error?.reason, directory: path,
    artifacts: artifact ? "artifacts/" + artifact : undefined,
    downloadedAssets: result?.downloadedAssets ?? totals?.downloadedAssets,
    missingAssets: result?.missingAssets ?? totals?.missingAssets,
    validation: result?.validation?.checks,
    patch: existsSync(join(runs, id, "changes.patch")) ? path + "/changes.patch" : undefined,
    resume: status === "pending" ? id : undefined };
}

function previous(root: string, input: z.infer<typeof design>) {
  if (!input.resume) return;
  const record = readRun(directory(root, "runs/codex"), input.resume);
  const error = record.result?.error;
  if (record.request.projectId !== input.projectId || record.request.target !== input.target
    || error?.code !== "PENDING" || !error.stitchRun) throw new Error("INVALID_RESUME");
  directory(root, "artifacts/" + error.stitchRun);
  return error.stitchRun;
}

function plan(root: string, command: CommandName, raw: unknown) {
  if (command === "status") return { command, ...idOnly.parse(raw) };
  const options = command === "implement" ? execution.extend(idOnly.shape).parse(raw) : design.parse(raw);
  if ("target" in options) {
    options.target = options.target.replaceAll("\\", "/").replace(/^\.\//, "").replace(/\/$/, "");
    checkTarget(root, options.target, options.prompt ?? fallback);
  }
  if (options.codexExecutable) options.codexExecutable = executable(root, options.codexExecutable, "codex");
  if (options.dockerExecutable) options.dockerExecutable = executable(root, options.dockerExecutable, "docker");
  if ("run" in options) return { command: "implement" as const, run: options.run, execution: options };
  const resume = previous(root, options);
  const mode = options.prompt ? "generate" : resume ? "resume" : "reuse";
  const run = options.dryRun || options.prepareOnly ? undefined : execution.parse({
    model: options.model, codexExecutable: options.codexExecutable,
    dockerExecutable: options.dockerExecutable, imageId: options.imageId,
  });
  return { command: "design-to-code" as const, input: options, mode, resume, execution: run };
}

class Stop extends Error {
  constructor(public readonly code: PhaseError["code"], public readonly stitchRun?: string) { super(code); }
}

async function review(manifest: AssetManifest, confirm: (text: string, word?: string) => Promise<void>) {
  const decisions: Record<string, "required" | "optional"> = Object.create(null);
  const acceptedMissing: string[] = [], verifiedLocalUse: string[] = [];
  const terms: string[] = [];
  for (const a of manifest.assets) {
    const label = [a.id, a.kind, a.usage, a.sourcePath ?? "", a.reason ?? ""].join(" ");
    if (a.needsDecision) {
      await confirm(label + " — confirm classification as optional", "optional");
      decisions[a.id] = "optional";
    }
    if (a.status !== "downloaded") {
      if (a.required || a.status === "discovered") throw new Stop("ASSET");
      await confirm(label + " — continue without this optional asset?");
      acceptedMissing.push(a.id);
    } else if (a.terms.localUse === "prohibited") throw new Stop("TERMS");
    else if (a.terms.localUse === "unknown" && a.sha256) {
      terms.push(label);
      verifiedLocalUse.push(a.sha256);
    }
  }
  if (terms.length) {
    await confirm(terms.join("\n") + "\nConfirm you independently verified local-use rights for every listed asset. No redistribution.", "verified");
  }
  return { decisions, acceptedMissing, verifiedLocalUse };
}

export async function runPipeline(command: CommandName, raw: unknown, io: PipelineIO) {
  const root = realpathSync(io.root);
  let args: ReturnType<typeof plan>;
  try {
    args = plan(root, command, raw);
    if (args.command === "status") {
      const view = summary(root, args.run);
      io.print(view);
      return 0;
    }
    if (args.command === "design-to-code" && args.input.dryRun) {
      io.print({ status: "dry-run", target: args.input.target, mode: args.mode,
        steps: ["screen", "assets", "tokens", "review", "stage", "preflight", "implement", "validate"] });
      return 0;
    }
  } catch {
    io.print({ status: "rejected", error: "INVALID_INPUT_OR_RUN" });
    return 2;
  }

  if (!io.ask) { io.print({ status: "rejected", error: "INTERACTIVE_CONFIRMATION_REQUIRED" }); return 2; }
  const { ask, signal } = io;
  const isDesign = args.command === "design-to-code";
  if (isDesign && !process.env.STITCH_API_KEY?.trim()) {
    io.print({ status: "rejected", error: "STITCH_KEY_REQUIRED" });
    return 2;
  }
  let id: string;
  let runs: string;
  try {
    runs = directory(root, "runs/codex", isDesign);
    if (args.command === "implement") {
      id = args.run;
      if (readRun(runs, id).status !== "prepared") throw new Error("RUN_NOT_READY");
    } else {
      const { input } = args;
      id = createRun(runs, { mode: input.prompt ? "generate" : "reuse", projectId: input.projectId,
        target: input.target, requestedModel: args.execution?.model, promptSha256: input.prompt ? sha(input.prompt) : undefined }).runId;
    }
  } catch { io.print({ status: "rejected", error: "RUN_NOT_READY" }); return 2; }

  let current: PipelineStep | undefined;
  let artifact: string | undefined;
  let started = 0;
  let timer: ReturnType<typeof setInterval> | undefined;
  const elapsed = () => Math.round(performance.now() - started);
  function log(event: "start" | "elapsed" | "end") {
    if (!current) return;
    const info = { step: current, event, elapsedMs: elapsed(), artifact };
    recordStep(runs, id, info);
    io.print({ runId: id, ...info });
  }
  function finish() {
    clearInterval(timer);
    log("end");
    current = undefined;
  }
  function step(name: PipelineStep) {
    finish();
    current = name;
    started = performance.now();
    log("start");
    timer = setInterval(() => {
      try { log("elapsed"); } catch { clearInterval(timer); }
    }, 30_000);
  }
  function check() { if (signal.aborted) throw new Stop("CANCELLED"); }
  async function confirm(text: string, word = "yes") {
    check();
    if (await ask(text + " [" + word + "] ") !== word) throw new Stop("CANCELLED");
    check();
  }
  let downloadedAssets = 0, missingAssets = 0;
  async function prepare(p: Extract<ReturnType<typeof plan>, { command: "design-to-code" }>) {
    const { input, resume } = p;
    const projectId = input.projectId;
    const outputDirectory = directory(root, "artifacts", true);
    const env = { STITCH_API_KEY: process.env.STITCH_API_KEY, STITCH_PROJECT_ID: projectId,
      STITCH_GENERATION_TIMEOUT_MS: process.env.STITCH_GENERATION_TIMEOUT_MS };
    const fetch: typeof globalThis.fetch = (url, init) => globalThis.fetch(url, { ...init,
      signal: init?.signal ? AbortSignal.any([init.signal, signal]) : signal });
    if (input.prompt) {
      transition(runs, id, "created", { status: "awaiting-confirmation" });
      step("generation-confirmation");
      await confirm("Generate one design via Stitch in dedicated project " + projectId +
        " without concurrent edits? Verify any charges and quota before proceeding.", "generate");
      transition(runs, id, "awaiting-confirmation", { status: "fetching" });
    } else transition(runs, id, "created", { status: "fetching" });
    step("screen");
    check();
    async function confirmScreen(candidate: string) {
      if (!DesignBundle.shape.screenId.safeParse(candidate).success || signal.aborted) return;
      const answer = await ask("Verify the new screen in the dedicated project. Type its exact ID " + candidate + " > ");
      return signal.aborted ? undefined : answer;
    }
    const screen = await acquireScreen(input.screenId ? { mode: "reuse", projectId, screenId: input.screenId }
      : resume ? { mode: "resume", projectId, run: resume, dedicatedProject: true, confirmScreen }
      : { mode: "generate", projectId, prompt: input.prompt!, dedicatedProject: true, confirmScreen },
    { env, outputDirectory, fetch });
    if (!("bundle" in screen)) {
      artifact = screen.run;
      throw new Stop(screen.error.code, screen.run);
    }
    artifact = basename(screen.directory);
    if (directory(outputDirectory, artifact) !== screen.directory || screen.bundle.projectId !== projectId
      || (input.screenId && input.screenId !== screen.bundle.screenId)) throw new Stop("INTEGRITY");
    check();
    step("assets");
    const collected = await collectAssets(screen, { env, fetch });
    const { manifest } = collected;
    downloadedAssets = manifest.assets.filter(a => a.status === "downloaded").length;
    missingAssets = manifest.assets.length - downloadedAssets;
    io.print({ runId: id, downloadedAssets, missingAssets, issues: manifest.assets.filter(a => a.needsDecision || a.status !== "downloaded")
      .map(a => ({ id: a.id, kind: a.kind, required: a.required, reason: a.reason, needsDecision: a.needsDecision })) });
    check();
    if (collected.status === "failed") throw new Stop("ASSET");
    step("tokens");
    const tokens = await extractDesignTokens(screen.directory);
    check();
    if (tokens.status === "failed" && !tokens.warnings.includes("NOT_PROVIDED")) throw new Stop("INTEGRITY");
    step("review");
    const permissions = await review(manifest, confirm);
    let acceptedTokenReport;
    if (tokens.status !== "complete") {
      acceptedTokenReport = sha(readFileSync(join(screen.directory, "tokens.json")));
      await confirm("Token report " + tokens.status + " (" + tokens.warnings.join(", ") + "). Continue with these limitations?");
    }
    check();
    step("stage");
    return prepareRun({ root, target: input.target, request: input.prompt ?? fallback,
      designDirectory: "artifacts/" + artifact, ...permissions, acceptedTokenReport }, id);
  }

  try {
    const staged = args.command === "design-to-code" ? await prepare(args) : undefined;
    const execution = args.execution;
    if (execution && (!staged || staged.status === "prepared")) {
      const { model, codexExecutable, dockerExecutable, imageId } = execution;
      const validation = { root, runId: id, signal, isolation: { dockerExecutable, imageId } };
      const event = await implementRun({ root, runId: id, model, executable: codexExecutable, timeoutMs: 900000, signal,
        preflight: async () => {
          step("preflight");
          const result = await preflightValidation(validation);
          if (result.status !== "passed") throw new StageError(result.reason === "INVALID_PLAN" ? "INVALID_PLAN"
            : "ISOLATION_UNAVAILABLE", undefined, "VALIDATION");
        },
        approve: async plan => {
          step("implementation-confirmation");
          return await ask("Start Codex " + plan.model + " in workspace-write mode for " + id +
            "? Confirm quota/cost and permission to send app and design inputs (" + plan.downloadedAssets +
            " downloaded, " + plan.missingAssets + " missing). [implement] ") === "implement";
        },
        onStarting: () => step("implement"),
      });
      if (event.status === "validating") {
        step("validate");
        await validateRun(validation);
      }
    }
  } catch (cause) {
    const state = readRun(runs, id);
    if (isDesign && (state.status === "created" || state.status === "fetching" ||
      (state.status === "awaiting-confirmation" && current === "generation-confirmation"))) {
      const totals = { downloadedAssets, missingAssets, changedFiles: [] };
      if (signal.aborted || (cause instanceof Stop && cause.code === "CANCELLED")) {
        transition(runs, id, state.status, { ...totals, status: "cancelled" });
      } else {
        const error: PhaseError = { phase: state.status, step: current,
          code: cause instanceof Stop ? cause.code : "STAGING", stitchRun: cause instanceof Stop ? cause.stitchRun : undefined };
        transition(runs, id, state.status, { ...totals, status: "failed", error });
      }
    } else {
      io.print({ runId: id, status: "stopped", error: "RUN_NOT_READY_OR_INTERRUPTED", step: current });
      return signal.aborted ? 130 : 1;
    }
  } finally { finish(); }
  const result = summary(root, id);
  io.print(result);
  if (signal.aborted || result.status === "cancelled") return 130;
  if (result.status === "pending") return 3;
  return result.status === "completed" || result.status === "prepared" ? 0 : 1;
}
