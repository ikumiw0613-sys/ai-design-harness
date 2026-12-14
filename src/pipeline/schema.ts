import { z } from "zod";
import type { CodexUsage } from "../providers/codex.js";

export const RunId = z.uuidv4();
export const RunStatus = z.enum([
  "created", "fetching", "verifying", "prepared", "awaiting-confirmation",
  "implementing", "validating", "completed", "failed", "cancelled", "interrupted",
]);
export type RunStatus = z.infer<typeof RunStatus>;
export const Terminal = RunStatus.extract(["completed", "failed", "cancelled", "interrupted"]);
export const Phase = RunStatus.exclude(Terminal.options);
export type Phase = z.infer<typeof Phase>;

const count = z.int().nonnegative();
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const timestamp = z.iso.datetime({ precision: 3 });
// Only structured identifiers and project-relative paths belong in records.
const identifier = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,95}$/)
  .refine(s => !/(?:sk-|AIza|gh[pousr]_|github_pat_|AKIA|eyJ|token|password|secret|api[_-]?key)/i.test(s)
    && !/[A-Za-z0-9]{32,}/.test(s.replace(/^node-[a-f0-9]{64}$/, "node")));
const path = z.string().max(512).refine(s => s.split("/").every(part =>
  identifier.safeParse(part).success && !part.endsWith(".")
  && !/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(part)));
export const ProjectPath = path;
const model = identifier.max(64);
export const AssetStatus = z.enum(["discovered", "downloaded", "unavailable", "blocked", "failed"]);
export type AssetStatus = z.infer<typeof AssetStatus>;
const permission = z.enum(["verified", "unknown", "prohibited"]);
export const AssetTerms = z.strictObject({ localUse: permission, redistribution: permission });
export type AssetTerms = z.infer<typeof AssetTerms>;

// User declarations for a single run. Never promote them into provider metadata.
export const ReviewLabel = identifier.refine(s => !/^(unknown|none|na)$/i.test(s));
const scope = z.enum(["allowed", "prohibited", "unknown"]);
export const AssetReview = z.strictObject({
  id: identifier, sha256: hash,
  origin: z.enum(["ai", "own", "third", "external", "unknown"]),
  generator: ReviewLabel.optional(), termsRef: ReviewLabel.optional(),
  thirdParty: z.enum(["none", "present", "unknown"]),
  termsStatus: z.enum(["reviewed", "not-applicable", "unknown"]),
  license: permission,
  purpose: z.literal("local-gallery-implementation"),
  localUse: scope, externalAI: scope,
  decision: z.enum(["use", "exclude"]),
  // Explicit declarations for this exact HTML or screenshot hash, never inferred from a scan.
  includesEmbedded: z.literal(true).optional(),
  screenshotClear: z.literal(true).optional(),
  // Only an explicit placement approval can override the original card artwork.
  requiredPlacement: z.literal("work-01").optional(),
});
export type AssetReview = z.infer<typeof AssetReview>;

export const Asset = z.strictObject({
  id: identifier,
  kind: z.enum(["html", "image", "screenshot", "design-config", "font-reference", "icon-reference", "unsupported"]),
  sourcePath: path.optional(), localPath: path.optional(),
  mimeType: z.enum(["text/html", "image/jpeg", "image/png", "application/javascript", "text/javascript"]).optional(),
  sizeBytes: z.int().positive().optional(), sha256: hash.optional(),
  width: z.int().positive().optional(), height: z.int().positive().optional(),
  usage: identifier, required: z.boolean(), status: AssetStatus, terms: AssetTerms,
  references: z.array(z.strictObject({ element: count, usage: identifier })).min(1).max(512).optional(),
  needsDecision: z.boolean().optional(),
  reason: z.enum(["NOT_ADVERTISED", "UNSUPPORTED", "UNAVAILABLE", "TERMS", "INVALID", "LIMIT", "REQUEST",
    "TIMEOUT", "SAVE", "INTEGRITY", "PATH", "AUTH", "QUOTA", "SESSION"]).optional(),
}).refine(a => {
  if (a.status !== "downloaded") return true;
  if (!a.sourcePath || !a.localPath || !a.sizeBytes || !a.sha256 || !a.mimeType) return false;
  switch (a.kind) {
    case "html": return a.mimeType === "text/html";
    case "design-config": return a.mimeType.endsWith("/javascript");
    case "image":
    case "screenshot": return !!a.width && !!a.height && a.mimeType.startsWith("image/");
    default: return false;
  }
});
export type Asset = z.infer<typeof Asset>;
export const DesignBundle = z.strictObject({
  schemaVersion: z.literal(1), provider: z.literal("stitch"),
  projectId: z.string().regex(/^\d{1,32}$/), screenId: identifier,
  sourceHtmlPath: path, htmlPath: path, screenshotPath: path.optional(), tokensPath: path.optional(),
  assets: z.array(Asset), constraints: z.array(identifier),
}).refine(b => new Set(b.assets.map(a => a.id)).size === b.assets.length
  && b.assets.some(a => a.kind === "html" && a.status === "downloaded"
    && a.localPath === b.htmlPath && a.sourcePath === b.sourceHtmlPath)
  && (!b.screenshotPath || b.assets.some(a => a.kind === "screenshot"
    && a.status === "downloaded" && a.localPath === b.screenshotPath)));
export type DesignBundle = z.infer<typeof DesignBundle>;

export const AssetManifest = DesignBundle.safeExtend({
  stopReason: Asset.shape.reason,
}).refine(b => {
  const files = b.assets.flatMap(a => a.localPath ? [a.localPath.toLowerCase()] : []);
  const sources = b.assets.flatMap(a => a.references && a.sourcePath ? [a.sourcePath] : []);
  return new Set(files).size === files.length && new Set(sources).size === sources.length
    && b.assets.every(a => !a.references || (a.status !== "discovered" &&
      (a.status !== "downloaded" || a.localPath?.startsWith("assets/"))));
});
export type AssetManifest = z.infer<typeof AssetManifest>;

export const TokenCategory = z.enum(["colors", "fontFamily", "fontSize", "spacing", "borderRadius",
  "boxShadow", "screens", "transitionDuration", "transitionDelay", "transitionTimingFunction"]);
export const TokenKey = z.string().regex(/^[\w./%-]{1,96}$/)
  .refine(key => !["__proto__", "constructor", "prototype"].includes(key));
export type TokenValue = string | number | TokenValue[] | { [key: string]: TokenValue };
const value: z.ZodType<TokenValue> = z.lazy(() => z.union([
  z.string().max(4096), z.number(), z.array(value), z.record(TokenKey, value),
]));
const layer = z.partialRecord(TokenCategory, z.record(TokenKey, value));
export const TokenWarning = z.enum(["NOT_PROVIDED", "NOT_DOWNLOADED", "AMBIGUOUS_CONFIG", "INVALID_MANIFEST",
  "INVALID_PATH", "INTEGRITY", "SIZE_LIMIT", "SYNTAX", "AST_LIMIT", "OUTPUT_LIMIT", "UNSAFE_KEY",
  "UNSUPPORTED_CONFIG", "DYNAMIC", "UNSUPPORTED_CATEGORY", "UNSAFE_VALUE", "DUPLICATE", "NO_TOKENS"]);
export type TokenWarning = z.infer<typeof TokenWarning>;
export const DesignTokens = z.strictObject({
  schemaVersion: z.literal(1),
  source: z.strictObject({ sourcePath: path, localPath: path, sha256: hash }).nullable(),
  status: z.enum(["complete", "partial", "failed"]),
  scope: z.literal("static-literals-only"),
  tokens: z.strictObject({ theme: layer, extend: layer }),
  overrides: z.array(z.array(TokenKey)),
  skipped: z.array(z.strictObject({ path: z.array(TokenKey), reason: TokenWarning })),
  warnings: z.array(TokenWarning),
}).refine(t => t.status === "failed" ? t.warnings.length > 0
  : t.source !== null && (t.status === "complete") === (t.warnings.length === 0 && t.skipped.length === 0));
export type DesignTokens = z.infer<typeof DesignTokens>;

// Paths in the input inventory are relative to either the run or the workspace
// (original only). tokens.json is a fixed filename, never a credential field.
export const InputPath = z.string().max(512).refine(s =>
  path.safeParse(s.replace(/(^|\/)tokens\.json$/, "$1design-values.json")).success);
export const InputFile = z.strictObject({
  path: InputPath, sizeBytes: count, sha256: hash,
  role: z.enum(["original", "baseline", "design", "reference", "implementation", "protected"]),
  mutable: z.boolean(),
}).refine(f => f.mutable === (f.role === "implementation"));
export type InputFile = z.infer<typeof InputFile>;
export const InputManifest = z.strictObject({
  parentRunId: RunId.optional(),
  validationPlan: z.literal("creative-gallery-v1").optional(),
  schemaVersion: z.literal(1), runId: RunId, target: InputPath, policy: z.literal("preserve"),
  files: z.array(InputFile).min(1).max(2048),
  verifiedLocalUse: z.array(hash), acceptedMissing: z.array(identifier),
  assetReviews: z.array(AssetReview).max(52).optional(),
  substitutions: z.record(identifier, path).optional(),
  decisions: z.record(identifier, z.enum(["required", "optional"])),
  acceptedTokenReport: hash.optional(),
}).refine(m => new Set(m.files.map(f => f.path.toLowerCase())).size === m.files.length
  && (m.assetReviews?.filter(r => r.requiredPlacement).length ?? 0) <= 1
  && (!m.assetReviews || new Set(m.assetReviews.map(r => r.id)).size === m.assetReviews.length));
export type InputManifest = z.infer<typeof InputManifest>;

export const PipelineStep = z.enum(["generation-confirmation", "screen", "assets", "tokens", "review", "stage",
  "preflight", "implementation-confirmation", "implement", "validate"]);
export type PipelineStep = z.infer<typeof PipelineStep>;
const termination = z.enum(["confirmed", "unconfirmed", "not-started"]);
export const ValidationCheck = z.strictObject({
  status: z.enum(["passed", "failed", "not-run", "cancelled"]),
  termination: termination.optional(),
  terminationReason: z.enum(["NOT_OBSERVED", "STATE_UNAVAILABLE", "IDENTITY_MISMATCH", "STILL_ACTIVE", "CLI_UNCONFIRMED"]).optional(),
  exitCode: z.int().nullable(), elapsedMs: count,
  reason: z.enum(["ISOLATION_UNAVAILABLE", "INVALID_PLAN", "INTEGRITY", "PREVIOUS_FAILURE",
    "PROCESS_FAILED", "TIMEOUT", "CANCELLED", "OUTPUT_LIMIT", "DIFF_LIMIT", "SAVE"]).optional(),
}).refine(c => (!c.terminationReason || c.termination === "unconfirmed")
  && (c.status === "passed" ? !c.reason && (c.exitCode === null || c.exitCode === 0)
    && (!c.termination || c.termination === "confirmed") : !!c.reason));
export type ValidationCheck = z.infer<typeof ValidationCheck>;
export const PipelineProgress = z.strictObject({
  kind: z.literal("pipeline"), runId: RunId, step: PipelineStep, pid: z.int().positive(),
  event: z.enum(["start", "elapsed", "end"]), at: timestamp, elapsedMs: count,
  artifact: z.string().regex(/^stitch-v2-[\w-]{6}$/).optional(),
  preflight: ValidationCheck.optional(),
}).refine(e => !e.preflight || (e.step === "preflight" && e.event === "end"));
export const PhaseError = z.strictObject({
  step: PipelineStep.optional(),
  stitchRun: z.string().regex(/^stitch-v2-[\w-]{6}$/).optional(),
  phase: Phase,
  file: InputPath.optional(),
  reason: z.enum(["UNSAFE_PATH", "LIMIT", "MISSING", "HASH", "SIZE", "SENSITIVE", "INVALID_INPUT",
    "UNVERIFIED", "UNRESOLVED", "WRITE", "UNEXPECTED", "ISOLATION_UNAVAILABLE", "INVALID_PLAN"]).optional(),
  code: z.enum(["AUTH", "PROJECT", "CONFIG", "REQUEST", "PENDING", "AMBIGUOUS", "CONFIRMATION_REQUIRED", "RESPONSE", "ASSET", "TERMS",
    "INTEGRITY", "STAGING", "MODEL_UNAVAILABLE", "PROCESS_FAILED", "TIMEOUT", "VALIDATION",
    "SAVE", "CANCELLED", "INTERRUPTED"]),
});
export type PhaseError = z.infer<typeof PhaseError>;
export const RunRequest = z.strictObject({
  projectId: DesignBundle.shape.projectId.optional(),
  target: InputPath.optional(),
  runId: RunId, startedAt: timestamp, mode: z.enum(["generate", "reuse"]),
  requestedModel: model.optional(), promptSha256: hash.optional(),
});
export type RunRequest = z.infer<typeof RunRequest>;
export const ImplementationOptions = z.strictObject({
  requestedModel: model, timeoutMs: z.int().min(1).max(3_600_000),
});
const usage = z.strictObject({
  inputTokens: count.optional(), cachedInputTokens: count.optional(), outputTokens: count.optional(),
}) satisfies z.ZodType<CodexUsage>;
export const ArtworkPath = path.regex(/^public\/artworks\/.+\.(svg|png|jpe?g|webp)$/i);
export const SubstitutionCategory = z.enum(["EXISTING_ARTWORK", "OMITTED"]);
export const SubstitutionReason = z.enum(["PRESERVE_EXISTING_ARTWORK", "ASSET_UNAVAILABLE", "ASSET_EXCLUDED"]);
const substitutionItems = z.array(z.strictObject({
  assetId: identifier, replacement: z.union([SubstitutionCategory, ArtworkPath]), reason: SubstitutionReason,
})).max(52).refine(items => new Set(items.map(item => item.assetId)).size === items.length);
export const SubstitutionAnswer = z.strictObject({ substitutions: substitutionItems });
// A model declaration is neither a user approval nor evidence of a file change.
const substitutionReport = z.union([
  z.strictObject({ status: z.literal("reported"), source: z.literal("model"), items: substitutionItems }),
  z.strictObject({ status: z.enum(["not-reported", "invalid"]) }),
]);
export const ImplementationRecord = z.strictObject({
  requestedModel: model, actualModel: model.optional(), exitCode: z.int().nullable(),
  elapsedMs: count, usage: usage.optional(),
  substitutionReport: substitutionReport.optional(),
  termination,
  error: z.enum(["INVALID_INPUT", "INVALID_PATH", "START_FAILED", "TIMEOUT", "CANCELLED",
    "OUTPUT_LIMIT", "INVALID_JSONL", "PROCESS_FAILED", "TURN_FAILED", "INCOMPLETE", "IO_ERROR",
    "MODEL_UNAVAILABLE", "AUTH", "USAGE_LIMIT"]).optional(),
  integrityError: PhaseError.optional(),
});
export type ImplementationRecord = z.infer<typeof ImplementationRecord>;
export const ImplementationHeartbeat = z.strictObject({
  kind: z.literal("elapsed"), runId: RunId, phase: z.literal("implementing"), at: timestamp, elapsedMs: count,
});
export const ProgressEvent = z.strictObject({
  implementation: ImplementationRecord.optional(),
  launch: ImplementationOptions.optional(),
  inputManifestSha256: hash.optional(),
  runId: RunId, status: RunStatus, startedAt: timestamp, finishedAt: timestamp,
  phase: Phase, error: PhaseError.optional(),
}).refine(e => e.startedAt <= e.finishedAt && (!e.error || e.error.phase === e.phase)
  && (!e.launch || e.status === "implementing") && (!e.implementation || e.phase === "implementing")
  && (e.status === "failed" ? !!e.error : !e.error));
export type ProgressEvent = z.infer<typeof ProgressEvent>;

export const FileChange = z.strictObject({
  path: InputPath, kind: z.enum(["added", "modified", "deleted"]),
  before: hash.nullable(), after: hash.nullable(),
  patch: z.enum(["text", "binary", "size-limit", "redacted"]),
});
export type FileChange = z.infer<typeof FileChange>;
export const ValidationReport = z.strictObject({
  runId: RunId, startedAt: timestamp, finishedAt: timestamp,
  checks: z.strictObject({
    original: ValidationCheck, protected: ValidationCheck, diff: ValidationCheck,
    test: ValidationCheck, typecheck: ValidationCheck, build: ValidationCheck,
  }),
  changes: z.array(FileChange).max(512),
});
export type ValidationReport = z.infer<typeof ValidationReport>;
export const PipelineResult = z.strictObject({
  validation: ValidationReport.optional(),
  runId: RunId, status: Terminal, startedAt: timestamp, finishedAt: timestamp, elapsedMs: count,
  requestedModel: model.optional(), actualModel: model.optional(), usage: usage.optional(),
  downloadedAssets: count, missingAssets: count, changedFiles: z.array(InputPath),
  warnings: z.tuple([z.literal("NO_CHANGES")]).optional(),
  error: PhaseError.optional(),
}).refine(r => (!r.validation || (r.runId === r.validation.runId &&
  (r.status !== "completed" || (Object.values(r.validation.checks).every(c => c.status === "passed")
    && r.validation.checks.test.exitCode === 0 && r.validation.checks.typecheck.exitCode === 0
    && r.validation.checks.build.exitCode === 0))))
  && (!r.warnings || (r.status === "completed" && r.changedFiles.length === 0 && r.validation?.changes.length === 0))
  && Date.parse(r.finishedAt) - Date.parse(r.startedAt) === r.elapsedMs
  && (r.status === "failed" ? !!r.error : !r.error));
export type PipelineResult = z.infer<typeof PipelineResult>;
