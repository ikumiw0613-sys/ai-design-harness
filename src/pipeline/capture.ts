import { createHash } from "node:crypto";
import { mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { readRun } from "./records.js";
import { RunId, type ValidationCheck } from "./schema.js";
import { approvedInputs, appSnapshot, directory, verifyInputs } from "./stage.js";
import { captureContainer, diff, galleryPlan, type Isolation } from "./validate.js";

export const conditions = {
  url: "http://127.0.0.1:4173/",
  viewports: [{ name: "desktop", width: 1440, height: 900 }, { name: "mobile", width: 390, height: 844 }],
  context: { locale: "ja-JP", timezoneId: "Asia/Tokyo", deviceScaleFactor: 1,
    colorScheme: "light", reducedMotion: "reduce", serviceWorkers: "block" },
  animations: "disabled", fullPage: false, timeoutMs: 20000,
} as const;

// Fixed exit codes from the image. Never persist raw application or browser diagnostics.
const failures: Record<number, string> = { 10: "BUILD", 11: "SERVER", 12: "BROWSER", 13: "PAGE" };
const imageEvidence = z.strictObject({
  position: z.boolean(), loaded: z.boolean(), visible: z.boolean(),
  sha256: z.string().regex(/^[a-f0-9]{64}$/).nullable(),
});
const output = z.strictObject({
  chromium: z.string().regex(/^\d+(\.\d+){1,4}$/),
  shots: z.array(z.strictObject({
    name: z.enum(["desktop", "mobile"]), png: z.string().max(10 * 1024 * 1024),
    image: imageEvidence.optional(),
    checks: z.strictObject({
      javascriptErrors: z.int().nonnegative(), pageErrors: z.int().nonnegative(),
      brokenImages: z.int().nonnegative(), horizontalOverflow: z.boolean(),
    }),
  })).length(2),
});

export function completedInputs(root: string, runId: string) {
  const runs = directory(root, "runs/codex");
  const dir = directory(runs, RunId.parse(runId));
  const { status, result } = readRun(runs, runId);
  if (status !== "completed" || !result?.validation) throw new Error("NOT_COMPLETED");
  const manifest = verifyInputs(root, runId, "after");
  if (manifest.assetReviews?.some(r => r.requiredPlacement)) approvedInputs(root, runId, manifest);
  const before = appSnapshot(dir, "baseline/app");
  const after = appSnapshot(dir, "work/app");
  const comparison = diff(before, after);
  if (!galleryPlan(manifest, before) || !galleryPlan(manifest, after) || comparison.limited
    || !isDeepStrictEqual(comparison.changes, result.validation.changes)) throw new Error("INTEGRITY");
  return { dir, before, after, manifest, comparison };
}

type Options = { root: string; runId: string; isolation: Isolation; signal?: AbortSignal; improvementId?: string };
type Shot = { image?: z.infer<typeof imageEvidence>; file: string; sha256: string; checks: z.infer<typeof output>["shots"][number]["checks"] };

// One fresh directory per attempt. Only a successful report represents a complete set.
export async function captureRun({ root, runId, isolation, signal, improvementId }: Options) {
  if (!/^sha256:[a-f0-9]{64}$/.test(isolation.imageId)) return { status: "failed", reason: "INVALID_IMAGE_ID" } as const;
  let snapshots: ReturnType<typeof completedInputs>;
  let dest: string;
  try {
    root = realpathSync(root);
    snapshots = completedInputs(root, runId);
    const owner = improvementId ? directory(root, "runs/improvements/" + RunId.parse(improvementId)) : snapshots.dir;
    dest = mkdtempSync(join(directory(owner, "screenshots", true), "capture-"));
  } catch {
    return { status: "failed", reason: "INVALID_RUN_OR_INPUT" } as const;
  }
  const path = relative(root, dest).split(sep).join("/");
  const required = snapshots.manifest.assetReviews?.find(r => r.requiredPlacement);
  const copy = required && [...snapshots.after].find(([name, f]) =>
    /^src\/.+\.jpe?g$/i.test(name) && f.sha256 === required.sha256)?.[0];
  const shots: Shot[] = [];
  const attempts: ValidationCheck[] = [];
  let chromium: string | undefined;
  let reason = "ISOLATION_UNAVAILABLE";
  let status: "failed" | "cancelled" | "captured" = "failed";
  try {
    const run = captureContainer(root, dest, isolation);
    if (!run) throw new Error();
    for (const phase of ["before", "after"] as const) {
      reason = "PROCESS_FAILED";
      const verifyFirstCard = phase === "after" && !!required;
      const response = await run(snapshots[phase], JSON.stringify(verifyFirstCard ? { ...conditions, verifyFirstCard } : conditions), signal);
      attempts.push(response.check);
      if (response.check.status !== "passed") {
        reason = failures[response.check.exitCode ?? -1] ?? response.check.reason ?? reason;
        throw new Error();
      }
      reason = "INVALID_CAPTURE";
      const data = output.parse(JSON.parse(response.output));
      if (chromium && chromium !== data.chromium) throw new Error();
      chromium = data.chromium;
      for (const [i, view] of conditions.viewports.entries()) {
        const shot = data.shots[i];
        const png = Buffer.from(shot.png, "base64");
        if (shot.name !== view.name || png.length < 45 || png.toString("base64") !== shot.png
          || png.subarray(0, 16).toString("hex") !== "89504e470d0a1a0a0000000d49484452"
          || png.readUInt32BE(16) !== view.width || png.readUInt32BE(20) !== view.height
          || png.subarray(-12).toString("hex") !== "0000000049454e44ae426082") throw new Error();
        const file = phase + "-" + view.name + ".png";
        reason = "SAVE";
        writeFileSync(join(dest, file), png, { flag: "wx", mode: 0o600 });
        shots.push({ file, image: shot.image, sha256: createHash("sha256").update(png).digest("hex"), checks: shot.checks });
        reason = "INVALID_CAPTURE";
      }
    }
    reason = "INTEGRITY";
    completedInputs(root, runId);
    status = "captured";
  } catch {
    status = signal?.aborted || reason === "CANCELLED" ? "cancelled" : "failed";
  }
  // A successful capture is evidence, not a design pass. Old workers without evidence fail closed.
  const verified = status === "captured" && required && copy && conditions.viewports.every(view => {
    const image = shots.find(s => s.file === "after-" + view.name + ".png")?.image;
    return image?.position && image.loaded && image.visible && image.sha256 === required.sha256;
  });
  const imageValidation = required
    ? { assetId: required.id, placement: required.requiredPlacement, expectedSha256: required.sha256,
      file: copy ?? null, status: verified ? "passed" : "failed" }
    : { status: "not-required" };
  const report = { schemaVersion: 1, runId, status, directory: path,
    reason: status === "captured" ? undefined : reason, imageId: isolation.imageId, chromium,
    conditions, attempts, shots, imageValidation };
  try {
    writeFileSync(join(dest, "capture.json"), JSON.stringify(report, null, 2) + "\n", { flag: "wx", mode: 0o600 });
  } catch { return { status: "failed", reason: "SAVE" } as const; }
  return report;
}
