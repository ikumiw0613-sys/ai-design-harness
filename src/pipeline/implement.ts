import { accessSync, constants, realpathSync } from "node:fs";
import { join } from "node:path";
import { runCodex, validateCodexPaths, type CodexResult } from "../providers/codex.js";
import { readRun, recordElapsed, transition } from "./records.js";
import { implementationInputs, StageError, verifyInputs } from "./stage.js";
import { ImplementationOptions, ImplementationRecord, SubstitutionAnswer, SubstitutionCategory, type PhaseError } from "./schema.js";

export type ImplementationApproval = {
  runId: string; model: string; executable: string; timeoutMs: number;
  workingDirectory: string; hasScreenshot: boolean; downloadedAssets: number; missingAssets: number;
};
type Options = {
  preflight?: () => Promise<void>;
  onStarting?: () => void;
  root: string; runId: string; model: string; executable: string; timeoutMs: number; signal?: AbortSignal;
  approve: (plan: Readonly<ImplementationApproval>) => boolean | Promise<boolean>;
};

async function confirmed(approve: Options["approve"], plan: ImplementationApproval, signal?: AbortSignal) {
  if (signal?.aborted) return false;
  const aborted = Promise.withResolvers<false>();
  const cancel = () => aborted.resolve(false);
  signal?.addEventListener("abort", cancel, { once: true });
  try { return await Promise.race([approve(Object.freeze(plan)), aborted.promise]) === true && !signal?.aborted; }
  finally { signal?.removeEventListener("abort", cancel); }
}

type ReportTargets = ReadonlyMap<string, string | undefined>;

function substitutionReport(answer: string | undefined, targets: ReportTargets): NonNullable<ImplementationRecord["substitutionReport"]> {
  if (answer === undefined) return { status: "not-reported" };
  if (Buffer.byteLength(answer) > 64 * 1024) return { status: "invalid" };
  if (!answer.trim()) return { status: "not-reported" };
  try {
    const raw: unknown = JSON.parse(answer);
    // Older prompts also permitted a bare empty array.
    const parsed = SubstitutionAnswer.safeParse(Array.isArray(raw) && !raw.length ? { substitutions: [] } : raw);
    if (!parsed.success) return { status: "invalid" };
    for (const { assetId, replacement } of parsed.data.substitutions) {
      if (!targets.has(assetId)) return { status: "invalid" };
      const approved = targets.get(assetId);
      if (approved ? replacement !== approved : !SubstitutionCategory.safeParse(replacement).success) {
        return { status: "invalid" };
      }
    }
    return { status: "reported", source: "model", items: parsed.data.substitutions };
  } catch {
    // Never persist parser diagnostics or the untrusted response.
    return { status: "invalid" };
  }
}

function summarize(model: string, response: CodexResult, elapsedMs: number, targets: ReportTargets): ImplementationRecord {
  const hints = [response.diagnostic?.jsonl, response.diagnostic?.stderr];
  const termination = response.termination ?? (response.exitCode === null ? "unconfirmed" : "confirmed");
  const error = response.status === "cancelled" ? "CANCELLED"
    : response.status === "success" && response.exitCode === 0 && termination === "confirmed" && !response.error ? undefined
    : response.error === "TIMEOUT" ? "TIMEOUT"
    : hints.find(h => h === "MODEL_UNAVAILABLE" || h === "AUTH" || h === "USAGE_LIMIT")
      ?? response.error ?? "PROCESS_FAILED";
  return ImplementationRecord.parse({
    requestedModel: model, elapsedMs, termination, error, exitCode: response.exitCode, usage: response.usage,
    substitutionReport: substitutionReport(response.answer, targets),
  });
}

async function execute(runs: string, id: string, input: Parameters<typeof runCodex>[0], model: string, targets: ReportTargets) {
  const started = performance.now();
  const elapsed = () => Math.round(performance.now() - started);
  const logging = new AbortController();
  const signal = input.signal ? AbortSignal.any([input.signal, logging.signal]) : logging.signal;
  const timer = setInterval(() => {
    try { recordElapsed(runs, id, elapsed()); }
    catch { logging.abort(); }
  }, 30_000);
  try {
    const response = await runCodex({ ...input, signal });
    const record = summarize(model, response, elapsed(), targets);
    if (logging.signal.aborted) record.error = "IO_ERROR";
    return record;
  } catch {
    return ImplementationRecord.parse({ requestedModel: model, elapsedMs: elapsed(),
      substitutionReport: { status: "not-reported" },
      termination: "unconfirmed", exitCode: null, error: signal.aborted && !logging.signal.aborted ? "CANCELLED" : "IO_ERROR" });
  } finally { clearInterval(timer); }
}

function phaseError(cause: unknown, phase: "awaiting-confirmation" | "implementing"): PhaseError {
  return { phase, ...(cause instanceof StageError ? cause.details : { code: "INTEGRITY" as const }) };
}

export async function implementRun({ root, runId, model, executable, timeoutMs, signal, approve, preflight, onStarting }: Options) {
  const launch = ImplementationOptions.safeParse({ requestedModel: model, timeoutMs });
  if (!launch.success || typeof approve !== "function") throw new Error("INVALID_IMPLEMENTATION_REQUEST");
  const allowedRoot = realpathSync(root);
  const runs = join(allowedRoot, "runs", "codex");
  if (realpathSync(runs) !== runs) throw new Error("INVALID_RUN_ROOT");
  const current = readRun(runs, runId);
  const anchor = current.events.at(-1)?.inputManifestSha256;
  if (!anchor || current.status !== "prepared" || (current.request.requestedModel && current.request.requestedModel !== model)) {
    throw new Error("RUN_NOT_READY");
  }
  // Claim before the first await. Only this transition's winner may prompt or finalize.
  transition(runs, runId, "prepared", { status: "awaiting-confirmation" });
  let downloadedAssets = 0, missingAssets = 0;
  const summary = () => ({ requestedModel: model, downloadedAssets, missingAssets, changedFiles: [] });
  let input;
  let targets: ReportTargets;
  try {
    const initial = implementationInputs(allowedRoot, runId, anchor);
    ({ downloadedAssets, missingAssets } = initial);
    const settings = { mode: "implement" as const, allowedRoot, workingDirectory: initial.work,
      model, timeoutMs, executable, signal, prompt: initial.prompt, imagePath: initial.imagePath };
    let trusted: string;
    try {
      trusted = (await validateCodexPaths(settings)).executable;
      accessSync(trusted, constants.X_OK);
    } catch { throw new StageError("UNSAFE_PATH", undefined, "CONFIG"); }
    if (!signal?.aborted) await preflight?.();
    const approved = await confirmed(approve, { runId, model, timeoutMs, executable: trusted,
      workingDirectory: initial.work, hasScreenshot: !!initial.imagePath, downloadedAssets, missingAssets }, signal);
    if (!approved || signal?.aborted) {
      return transition(runs, runId, "awaiting-confirmation", { ...summary(), status: "cancelled" });
    }
    const checked = implementationInputs(allowedRoot, runId, anchor);
    if (checked.prompt !== initial.prompt || checked.imagePath !== initial.imagePath || realpathSync(trusted) !== trusted) {
      throw new StageError("HASH");
    }
    input = { ...settings, executable: trusted };
    targets = checked.reportTargets;
  } catch (error) {
    if (signal?.aborted) return transition(runs, runId, "awaiting-confirmation", { ...summary(), status: "cancelled" });
    return transition(runs, runId, "awaiting-confirmation", {
      ...summary(), status: "failed", error: phaseError(error, "awaiting-confirmation"),
    });
  }

  onStarting?.();
  transition(runs, runId, "awaiting-confirmation", { status: "implementing" }, { launch: launch.data });
  const implementation = await execute(runs, runId, input, model, targets);
  try { verifyInputs(allowedRoot, runId, "after", anchor); }
  catch (error) { implementation.integrityError = phaseError(error, "implementing"); }
  const code = implementation.error;
  const totals = { ...summary(), usage: implementation.usage };
  if (implementation.integrityError || (code && code !== "CANCELLED")) {
    const error: PhaseError = implementation.integrityError ?? { phase: "implementing",
      code: code === "MODEL_UNAVAILABLE" || code === "TIMEOUT" || code === "AUTH" ? code : "PROCESS_FAILED" };
    return transition(runs, runId, "implementing", { ...totals, status: "failed", error }, { implementation });
  }
  if (code === "CANCELLED") {
    return transition(runs, runId, "implementing", { ...totals, status: "cancelled" }, { implementation });
  }
  return transition(runs, runId, "implementing", { status: "validating" }, { implementation });
}
