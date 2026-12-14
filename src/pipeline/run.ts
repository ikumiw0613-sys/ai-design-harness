import { createHash } from "node:crypto";
import { accessSync, constants, existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, isAbsolute, join, relative } from "node:path";
import { z } from "zod";
import { acquireScreen } from "./screen.js";
import { collectAssets, conditionsKnown, mayUse, replaceable } from "./assets.js";
import { extractDesignTokens } from "./tokens.js";
import { checkTarget, directory, prepareRun, replacementCandidates, StageError, validationAssets, verifyInputs } from "./stage.js";
import { implementRun } from "./implement.js";
import { preflightValidation, validateRun } from "./validate.js";
import { createRun, readRun, recordStep, transition } from "./records.js";
import { AssetReview, DesignBundle, ImplementationOptions, ReviewLabel, RunId,
  type Asset, type AssetManifest, type PhaseError, type PipelineStep, type ValidationCheck } from "./schema.js";

export type PipelineIO = {
  root: string;
  signal: AbortSignal;
  print: (message: object) => void;
  ask?: (message: string) => Promise<string>;
};
type CommandName = "design-to-code" | "implement" | "status";
export const execution = z.strictObject({
  model: ImplementationOptions.shape.requestedModel,
  codexExecutable: z.string().min(1), dockerExecutable: z.string().min(1),
  imageId: z.string().regex(/^sha256:[a-f0-9]{64}$/),
});
const design = execution.partial().extend({
  target: z.string().min(1), projectId: DesignBundle.shape.projectId,
  prompt: z.string().trim().min(1).max(8000).optional(), screenId: DesignBundle.shape.screenId.optional(),
  requireFirstImage: AssetReview.shape.id.optional(),
  resume: RunId.optional(), prepareOnly: z.boolean().optional(), dryRun: z.boolean().optional(),
}).refine(o => [o.prompt, o.screenId, o.resume].filter(Boolean).length === 1 && !(o.dryRun && o.prepareOnly));
const idOnly = z.strictObject({ run: RunId });
const sha = (s: string | Buffer) => createHash("sha256").update(s).digest("hex");
const fallback = "Recreate the selected Stitch design and preserve all existing functionality and data.";

export function executable(root: string, path: string, name: string) {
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
    preflight: steps.find(s => s.preflight)?.preflight,
    validation: result?.validation?.checks,
    warnings: result?.warnings,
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

type Ask = NonNullable<PipelineIO["ask"]>;
const label = (a: Asset) => [a.id, a.kind, a.usage, a.sourcePath, a.reason,
  a.references && "参照箇所=" + [...new Set(a.references.map(r => r.usage))].join(","),
  a.required ? "必須" : a.needsDecision ? "要分類" : "任意", "ローカル許諾=" + a.terms.localUse, "再配布=" + a.terms.redistribution].filter(Boolean).join(" ");

async function reviewGroup(remaining: Asset[], ask: Ask) {
  const answer = await ask("【出所】同じ出所・条件の素材を選択（HTML・画面内の素材も含む）。Stitch 取得だけでは AI 生成と判定しません。\n"
    + remaining.map(label).join("\n")
    + "\nai=自分でAI生成 / own=自作（第三者素材・適用規約なし）/ third=第三者 / external=外部フォント・アイコン / unknown=不明\n"
    + "区分と対象IDを入力（例 ai all は残り全件、own html,screenshot は指定分）。第三者素材を含む場合・外部は1件ずつ。cancel で中止 > ");
  const [origin, ids, extra] = answer.split(/\s+/);
  const list = ids?.split(",") ?? [];
  const selected = ids === "all" ? remaining : remaining.filter(a => list.includes(a.id));
  if (extra || !ids || !selected.length || (ids !== "all" && selected.length !== list.length)
    || !AssetReview.shape.origin.safeParse(origin).success
    || (["third", "external"].includes(origin) && selected.length !== 1)
    || selected.some(a => a.terms.localUse !== selected[0].terms.localUse
      || a.terms.redistribution !== selected[0].terms.redistribution)) throw new Stop("CANCELLED");

  const info = AssetReview.parse({
    id: selected[0].id, sha256: selected[0].sha256, origin, purpose: "local-gallery-implementation",
    thirdParty: origin === "own" ? "none" : origin === "ai" || origin === "unknown" ? "unknown" : "present",
    termsStatus: origin === "own" ? "not-applicable" : "unknown", license: "unknown",
    localUse: "unknown", externalAI: "unknown", decision: "exclude",
  });
  if (origin === "ai") {
    const details = await ask("【AI生成】生成元 確認した適用規約ID 第三者素材(none/present/unknown)"
      + " を空白区切りで入力。不明な項目は unknown。IDは英数字・._- のみ、秘密情報は入力しない > ");
    const [generator, terms, third, rest] = details === "unknown" ? ["unknown", "unknown", "unknown"] : details.split(/\s+/);
    if (rest || !third || (third === "present" && selected.length !== 1)) throw new Stop("CANCELLED");
    if (generator !== "unknown") info.generator = ReviewLabel.parse(generator);
    if (terms !== "unknown") info.termsRef = ReviewLabel.parse(terms);
    info.thirdParty = AssetReview.shape.thirdParty.parse(third);
  } else if (info.thirdParty === "present") {
    const terms = await ask("【個別確認】確認した適用規約・契約のID（英数字・._- のみ、秘密情報不可）。未確認は unknown > ");
    if (terms !== "unknown") info.termsRef = ReviewLabel.parse(terms);
  }
  if (info.termsRef) info.termsStatus = "reviewed";
  if (info.thirdParty === "present" && info.termsRef) {
    const license = await ask("【個別許諾】第三者の利用許諾を確認済みなら verified、禁止は prohibited、未確認は unknown > ");
    info.license = AssetReview.shape.license.parse(license);
  }
  if (conditionsKnown(selected[0], info)) {
    const scope = await ask("【利用条件】" + selected.map(a => a.id).join(", ")
      + "\nHTML はインラインCSS・インラインSVGなど埋め込み内容を含む全文が対象です。画像とスクリーンショットは各ファイル単位です。"
      + "\nGallery のローカル実装・検証と外部AI（Codex）への提供について確認した条件を入力。再配布は対象外。\n"
      + "both=両方可能 / local=ローカルのみ可能・提供禁止 / denied=利用禁止 / unknown=未確認 > ");
    if (!["both", "local", "denied", "unknown"].includes(scope)) throw new Stop("CANCELLED");
    info.localUse = scope === "denied" ? "prohibited" : scope === "unknown" ? "unknown" : "allowed";
    info.externalAI = scope === "both" ? "allowed" : scope === "local" ? "prohibited" : "unknown";
  }
  const reviews = selected.map(a => ({ ...info, id: a.id, sha256: a.sha256! }));
  if (reviews.every((r, i) => mayUse(selected[i], r))) {
    const choice = await ask("【今回の採否】上記の素材を使う場合は use、除外は exclude。ここでは権利の認定・送信は行いません。 > ");
    if (choice !== "use" && choice !== "exclude") throw new Stop("CANCELLED");
    for (const r of reviews) r.decision = choice;
  }
  return reviews;
}

async function review(manifest: AssetManifest, ask: Ask, confirm: (text: string, word?: string) => Promise<void>,
  candidates: ReturnType<typeof replacementCandidates>, embedded: Awaited<ReturnType<typeof collectAssets>>["embedded"]) {
  const decisions: Record<string, "required" | "optional"> = Object.create(null);
  const substitutions: Record<string, string> = Object.create(null);
  const reviewedReplacements: Record<string, string> = Object.create(null);
  const assetReviews: AssetReview[] = [];
  const undecided = manifest.assets.filter(a => a.needsDecision);
  if (undecided.length) {
    await confirm(undecided.map(label).join("\n") + "\n【分類】全件を任意扱いにする場合のみ入力。必須なら中止。", "optional");
    for (const a of undecided) decisions[a.id] = "optional";
  }
  let remaining = manifest.assets.filter(a => a.status === "downloaded");
  while (remaining.length) {
    const group = await reviewGroup(remaining, ask).catch(error => {
      if (error instanceof z.ZodError) throw new Stop("CANCELLED");
      throw error;
    });
    const excluded = remaining.filter(a => group.some(r => r.id === a.id && r.decision === "exclude"));
    for (const a of excluded) {
      if (a.kind === "html" || a.kind === "design-config" || (a.required && (!replaceable(a) || !candidates.length))) {
        throw new Stop("TERMS");
      }
    }
    assetReviews.push(...group);
    remaining = remaining.filter(a => !group.some(r => r.id === a.id));
  }
  const omitted = manifest.assets.filter(a => !assetReviews.some(r => r.id === a.id && r.decision === "use"));
  if (embedded.length) {
    const kinds = embedded.map(kind => kind === "inline-svg" ? "インラインSVG" : "インラインCSS");
    await confirm("【埋め込み確認】HTML 内に " + kinds.join("・") + " を検出しました。個別ファイルを除外しても埋め込み内容は残ります。"
      + "\n埋め込み内容すべての利用と Codex への提供を確認し、採用する場合のみ入力。不明なら cancel で中止。", "embedded");
    const html = manifest.assets.find(a => a.kind === "html" && a.localPath === manifest.htmlPath);
    const approval = assetReviews.find(r => r.id === html?.id && r.decision === "use");
    if (!approval) throw new Stop("TERMS");
    approval.includesEmbedded = true;
  }
  const screenshot = manifest.assets.find(a => a.kind === "screenshot");
  const screenReview = assetReviews.find(r => r.id === screenshot?.id && r.decision === "use");
  if (screenReview && omitted.some(a => a.kind === "image")) {
    await confirm("【画面の確認】除外・欠損画像がスクリーンショットに写っていないことを目視確認した場合のみ入力。自動判定は行いません。不明なら中止し画面も除外してください。", "clear");
    screenReview.screenshotClear = true;
  }
  for (const a of omitted.filter(a => a.required)) {
    if (!replaceable(a) || !candidates.length) throw new Stop("ASSET");
    const answer = await ask("【必須画像の代替】" + label(a) + "\n元画像のファイルを除外し、実装には既存アプリの画像を使います。HTML・CSS 内の参照は残ります。利用・外部AI提供可能な候補のみ承認してください。\n"
      + candidates.map(({ path }, i) => (i + 1) + " " + path).join("\n") + "\n承認は replace 番号（例 replace 1）、中止は cancel > ");
    const index = /^replace ([1-9]\d*)$/.exec(answer)?.[1];
    const selected = index && candidates[Number(index) - 1];
    if (!selected) throw new Stop("CANCELLED");
    substitutions[a.id] = selected.path;
    reviewedReplacements[selected.path] = selected.sha256;
  }
  const optional = omitted.filter(a => !a.required);
  if (optional.length) await confirm(optional.map(label).join("\n")
    + "\n【続行のみ】上記の任意素材を個別ファイルとして使わず続行しますか？ HTML・CSS 内の参照は残ります。利用許諾・再配布の確認にはなりません。");
  return { decisions, acceptedMissing: optional.map(a => a.id), assetReviews, substitutions, reviewedReplacements,
    reviewedManifest: manifest };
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
  const { ask: question, signal } = io;
  let waiting = false;
  async function ask(text: string) {
    check();
    waiting = true;
    try {
      const answer = await question(text);
      check();
      if (current === "review" && (!answer || answer === "cancel")) throw new Stop("CANCELLED");
      return answer;
    } finally { waiting = false; }
  }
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
      if (!verifyInputs(root, id).assetReviews) {
        io.print({ status: "rejected", error: "ASSET_REVIEW_REQUIRED", runId: id });
        return 2;
      }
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
  function log(event: "start" | "elapsed" | "end", preflight?: ValidationCheck) {
    if (!current) return;
    const info = { step: current, event, elapsedMs: elapsed(), artifact, preflight };
    recordStep(runs, id, info);
    if (!waiting || event !== "elapsed") io.print({ runId: id, ...info });
  }
  function finish(preflight?: ValidationCheck) {
    clearInterval(timer);
    log("end", preflight);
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
    const candidates = manifest.assets.some(replaceable) ? replacementCandidates(root, input.target) : [];
    const missing = manifest.assets.filter(a => a.required && a.status !== "downloaded");
    if (collected.status === "failed" || (missing.length && !candidates.length)) {
      io.print({ runId: id, substitution: "unavailable", required: missing.map(a => a.id),
        message: "取得エラーまたは代替できない必須素材があるため停止します。" });
      throw new Stop("ASSET");
    }
    step("tokens");
    const tokens = await extractDesignTokens(screen.directory);
    check();
    if (tokens.status === "failed" && !tokens.warnings.includes("NOT_PROVIDED")) throw new Stop("INTEGRITY");
    step("review");
    const permissions = await review(manifest, ask, confirm, candidates, collected.embedded);
    if (input.requireFirstImage) {
      const image = manifest.assets.find(a => a.id === input.requireFirstImage && a.kind === "image");
      const approval = permissions.assetReviews.find(r => r.id === input.requireFirstImage);
      if (!image || image.mimeType !== "image/jpeg" || approval?.decision !== "use" || !mayUse(image, approval)) {
        throw new Stop("TERMS");
      }
      await confirm("【必須表示の承認】" + label(image) + " SHA-256 " + approval.sha256
        + "\n一覧の先頭作品 01（Quiet Shapes / Mika Sato、#work-01）の画像をこの JPEG に差し替えます。"
        + "作品データ・詳細画面は維持します。配置を承認する場合のみ入力してください。", "place");
      approval.requiredPlacement = "work-01";
    }
    let acceptedTokenReport;
    if (tokens.status !== "complete") {
      acceptedTokenReport = sha(readFileSync(join(screen.directory, "tokens.json")));
      await confirm("【続行のみ】デザイントークン " + tokens.status + " (" + tokens.warnings.join(", ") + ")。不足した状態で続行しますか？");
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
          finish(result);
          if (result.status !== "passed") throw new StageError(result.reason === "INVALID_PLAN" ? "INVALID_PLAN"
            : "ISOLATION_UNAVAILABLE", undefined, "VALIDATION");
        },
        approve: async plan => {
          step("implementation-confirmation");
          return await ask("【実行承認】Codex " + plan.model + " (workspace-write) " + id +
            "\nアプリと確認済みのデザイン入力を送信します（採用 " + plan.downloadedAssets +
            "、欠損・除外 " + plan.missingAssets + "）。" +
            "\n作業ディレクトリ外の読み取りを完全には制限できません。範囲外の書き込み拒否も保証できません。" +
            "\nローカル設定や MCP が権限や通信に影響する可能性があります。子孫プロセスの終了も保証できません。" +
            "\nモデルとの通信と、実装中に生成コードやコマンドが行う通信は別です。後者の遮断は保証できません。" +
            "\n生成コードの検証は外部ネットワークを無効にした Docker 隔離環境で行います。" +
            "\nこれらの制約、利用枠・費用と送信を承認し、実行しますか？ [implement] ") === "implement";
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
        if (cause instanceof Stop && cause.code === "TERMS") io.print({ runId: id, substitution: "unavailable",
          message: "必須素材が未確認・利用不可または不採用です。代替できないため停止します。" });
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
