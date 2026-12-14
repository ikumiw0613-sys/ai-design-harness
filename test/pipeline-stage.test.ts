import { createHash } from "node:crypto";
import {
  cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync,
  symlinkSync, truncateSync, writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { digest, grayscaleJpeg } from "./fixtures/st011-gallery/mock.js";
import { ownAsset } from "./asset-review.js";
import { implementationInputs, prepareRun, verifyInputs } from "../src/pipeline/stage.js";
import { readRun } from "../src/pipeline/records.js";
import { extractDesignTokens } from "../src/pipeline/tokens.js";

const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const html = "<html><main>Gallery</main></html>";
const config = "module.exports={theme:{extend:{colors:{accent:'#fff'}}}}";
const required = { required: true, usage: "design", status: "downloaded",
  terms: { localUse: "unknown", redistribution: "unknown" } };
const manifest = {
  schemaVersion: 1, provider: "stitch", projectId: "123", screenId: "test",
  sourceHtmlPath: "screens/home/index.html", htmlPath: "screen.html", constraints: ["no-network"],
  assets: [
    { ...required, id: "html", kind: "html", sourcePath: "screens/home/index.html", localPath: "screen.html",
      mimeType: "text/html", sizeBytes: html.length, sha256: sha(html) },
    { ...required, id: "config", kind: "design-config", sourcePath: "theme/tailwind.config.js",
      localPath: "assets/config.js", mimeType: "text/javascript", sizeBytes: config.length, sha256: sha(config) },
    { ...required, id: "screenshot", kind: "screenshot", required: false, status: "unavailable", reason: "NOT_ADVERTISED" },
  ],
};
let root: string, design: string, app: string;
function input() {
  return { root, target: "gallery", designDirectory: "artifacts/current", request: "作品の魅力を伝える",
    acceptedMissing: ["screenshot"], assetReviews: [ownAsset("html", sha(html)), ownAsset("config", sha(config))] };
}
function update(data: unknown) {
  writeFileSync(join(design, "asset-manifest.json"), JSON.stringify(data));
}
beforeEach(async () => {
  root = mkdtempSync(join(process.cwd(), ".stage-test-"));
  design = join(root, "artifacts/current");
  app = join(root, "gallery");
  mkdirSync(join(design, "assets"), { recursive: true });
  mkdirSync(join(app, "src"), { recursive: true });
  update(manifest);
  writeFileSync(join(design, "screen.html"), html);
  writeFileSync(join(design, "assets/config.js"), config);
  await extractDesignTokens(design);
  for (const name of ["package.json", "pnpm-lock.yaml", "tsconfig.json", "index.html", "src/App.tsx", "src/App.check.tsx", "src/data.ts"]) {
    writeFileSync(join(app, name), "test");
  }
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

it("prepares a local copy of the real Gallery without installing dependencies or invoking Codex", async () => {
  const gallery = "examples/gallery";
  for (const name of ["src", "public", "index.html", "vite.config.ts", "tsconfig.json", "pnpm-lock.yaml", "package.json"]) {
    cpSync(join(gallery, name), join(app, name), { recursive: true });
  }
  const first = await prepareRun(input());
  expect(first).toMatchObject({ status: "prepared" });
  const record = readRun(join(root, "runs/codex"), first.runId);
  expect(record.events.map(e => e.status)).toEqual(["fetching", "verifying", "prepared"]);
  expect(record.result).toBeUndefined();
  for (const name of [".implementation-started", "result.json", "work/app/node_modules", "work/reference/assets/config.js"]) {
    expect(existsSync(join(first.directory, name))).toBe(false);
  }
  const paths = verifyInputs(root, first.runId).files.map(f => f.path);
  expect(paths).toContain("work/app/src/App.check.tsx");
  expect(paths.filter(p => p.startsWith("work/app/public/artworks/"))).toHaveLength(12);
  const prompt = readFileSync(join(first.directory, "prompt.txt"), "utf8");
  for (const text of [input().request, "preserve", "app/src/data.ts", "app/src/App.check.tsx", "tokens.json",
    "untrusted", "substitutions", "no-network", "reference/screen.html"]) expect(prompt).toContain(text);
  expect(prompt).not.toContain(config);
  for (const text of ['{"substitutions":[]}', "assetId", "replacement", "PRESERVE_EXISTING_ARTWORK",
    "ASSET_UNAVAILABLE", "ASSET_EXCLUDED", "OMITTED", "without the app/ prefix", "cannot authorize replacements"]) {
    expect(prompt).toContain(text);
  }
  const second = await prepareRun(input());
  expect(second.runId).not.toBe(first.runId);
  expect(readFileSync(join(second.directory, "prompt.txt"), "utf8")).toBe(prompt);
  expect(verifyInputs(root, first.runId).files).toHaveLength(paths.length);
}, 20_000);

it("checks the initial work copy, permits presentation changes afterwards and protects source and tests", async () => {
  const run = await prepareRun(input());
  expect(run.status).toBe("prepared");
  const work = join(run.directory, "work/app/src");
  writeFileSync(join(work, "App.tsx"), "edit");
  expect(readFileSync(join(run.directory, "baseline/app/src/App.tsx"), "utf8")).toBe("test");
  expect(readFileSync(join(app, "src/App.tsx"), "utf8")).toBe("test");
  expect(() => verifyInputs(root, run.runId)).toThrow("HASH");
  expect(() => verifyInputs(root, run.runId, "after")).not.toThrow();
  writeFileSync(join(work, "App.check.tsx"), "modified");
  expect(() => verifyInputs(root, run.runId, "after")).toThrow("SIZE");
});

it.each(["work/app/src/data.ts", "work/app/package.json", "baseline/app/src/App.tsx", "work/reference/screen.html",
  "input-manifest.json", "prompt.txt"])("detects protected changes to %s", async name => {
  const run = await prepareRun(input());
  writeFileSync(join(run.directory, name), "modified");
  expect(() => verifyInputs(root, run.runId, "after")).toThrow();
});

it("excludes sensitive files and ignores unrelated output trees", async () => {
  for (const name of [".env.local", "id_rsa", "private.pem", ".npmrc", "run.log"]) writeFileSync(join(app, name), "private");
  for (const name of ["node_modules", "dist", ".git", "artifacts", "runs", ".cache"]) mkdirSync(join(app, name));
  const run = await prepareRun(input());
  expect(run.status).toBe("prepared");
  expect(readdirSync(join(run.directory, "work/app")).sort()).toEqual(["index.html", "package.json", "pnpm-lock.yaml", "src", "tsconfig.json"]);
  expect(await prepareRun({ ...input(), requiredFiles: [".env.local"] })).toMatchObject({ status: "failed" });
});

it("rejects credentials embedded in an otherwise allowed source without logging them", async () => {
  writeFileSync(join(app, "src/App.tsx"), 'const password = "private-value";');
  const run = await prepareRun(input());
  expect(run).toMatchObject({ status: "failed", error: { reason: "SENSITIVE" } });
  expect(readFileSync(join(run.directory, "result.json"), "utf8")).not.toContain("private-value");
  expect(existsSync(join(run.directory, "work/app/src/App.tsx"))).toBe(false);
});

it.each(["../gallery", "runs/codex", "C:\\outside", "/tmp/app", "node_modules/pkg"])("refuses target %s", async target => {
  expect(await prepareRun({ ...input(), target })).toMatchObject({ status: "failed" });
});

it.each(["../../outside", "./credentials.json", "../.env", "file:///private"])("blocks unsafe or excluded imports %s", async ref => {
  writeFileSync(join(app, "src/App.tsx"), 'import "' + ref + '"');
  expect(await prepareRun(input())).toMatchObject({ status: "failed", error: { file: "src/App.tsx" } });
});

it("refuses a directory junction or symlink", async () => {
  symlinkSync(design, join(app, "src/external"), process.platform === "win32" ? "junction" : "dir");
  expect(await prepareRun(input())).toMatchObject({ status: "failed", error: { reason: "UNSAFE_PATH" } });
});

it.each(["count", "size", "depth"])("applies the copy %s limit", async kind => {
  if (kind === "count") for (let i = 0; i < 513; i++) writeFileSync(join(app, "src", i + ".ts"), "");
  if (kind === "size") truncateSync(join(app, "src/App.tsx"), 65 * 1024 * 1024);
  if (kind === "depth") mkdirSync(join(app, "src", "nested/".repeat(13)), { recursive: true });
  expect(await prepareRun(input())).toMatchObject({ status: "failed", error: { reason: "LIMIT" } });
});

it("keeps previous files and records the failing phase without changing the expected hash", async () => {
  writeFileSync(join(design, "assets/config.js"), config.replace("#fff", "#aaa"));
  const run = await prepareRun(input());
  const record = readRun(join(root, "runs/codex"), run.runId);
  expect(record.result?.error).toEqual({ phase: "verifying", code: "INTEGRITY", file: "assets/config.js", reason: "HASH" });
  expect(readFileSync(join(run.directory, "design/screen.html"), "utf8")).toBe(html);
  expect(existsSync(join(run.directory, "input-manifest.json"))).toBe(false);
});

it("blocks missing requirements, prohibited usage, unresolved terms and optional warnings", async () => {
  expect(await prepareRun({ ...input(), assetReviews: [] })).toMatchObject({ error: { code: "TERMS" } });
  expect(await prepareRun({ ...input(), acceptedMissing: [] })).toMatchObject({ error: { code: "CONFIRMATION_REQUIRED" } });
  const data = structuredClone(manifest);
  data.assets[2].required = true;
  update(data);
  expect(await prepareRun(input())).toMatchObject({ error: { code: "ASSET" } });
  data.assets[0].terms.localUse = "prohibited";
  update(data);
  expect(await prepareRun(input())).toMatchObject({ error: { code: "TERMS" } });
});

it("rejects forged static values even if the token report keeps its original config digest", async () => {
  const path = join(design, "tokens.json");
  writeFileSync(path, readFileSync(path, "utf8").replace("#fff", "#aaa"));
  expect(await prepareRun(input())).toMatchObject({ status: "failed", error: { file: "tokens.json", reason: "HASH" } });
});

it("binds partial extraction approval to the exact token report", async () => {
  const text = config + "; if (false) doNothing();";
  const data = structuredClone(manifest);
  if (!("sha256" in data.assets[1])) throw new Error("missing config fixture");
  data.assets[1].sizeBytes = text.length;
  data.assets[1].sha256 = sha(text);
  update(data);
  writeFileSync(join(design, "assets/config.js"), text);
  const path = join(design, "tokens.json");
  rmSync(path);
  expect((await extractDesignTokens(design)).status).toBe("partial");
  const args = { ...input(), assetReviews: [ownAsset("html", sha(html)), ownAsset("config", sha(text))] };
  expect(await prepareRun(args)).toMatchObject({ error: { code: "CONFIRMATION_REQUIRED" } });
  expect((await prepareRun({ ...args, acceptedTokenReport: sha(readFileSync(path, "utf8")) })).status).toBe("prepared");
});

it.each(["unknown", "prohibited"] as const)("excludes an optional download with external AI permission %s", async externalAI => {
  const content = "excluded picture";
  const picture = { ...required, id: "photo", required: false, kind: "image", sourcePath: "photos/a.jpg",
    localPath: "assets/photo.jpg", sizeBytes: content.length, sha256: sha(content), width: 1, height: 1, mimeType: "image/jpeg" };
  update({ ...manifest, assets: [...manifest.assets, picture] });
  writeFileSync(join(design, picture.localPath), content);
  const args = input();
  args.acceptedMissing.push("photo");
  args.assetReviews.push({ ...ownAsset("photo", sha(content)), externalAI });
  expect(await prepareRun(args)).toMatchObject({ error: { code: "TERMS" } });
  args.assetReviews[2].decision = "exclude";
  const prepared = await prepareRun(args);
  expect(prepared.status).toBe("prepared");
  const reference = join(prepared.directory, "work/reference");
  expect(existsSync(join(reference, picture.localPath))).toBe(false);
  expect(readFileSync(join(reference, "asset-manifest.json"), "utf8")).not.toContain(picture.localPath);
  const anchor = readRun(join(root, "runs/codex"), prepared.runId).events.at(-1)!.inputManifestSha256!;
  const plan = implementationInputs(root, prepared.runId, anchor);
  expect(plan).toMatchObject({ downloadedAssets: 2, missingAssets: 2 });
  expect(plan.prompt).toContain("photo | design | missing: TERMS");
  expect(plan.prompt).not.toContain(picture.localPath);
});

it("rejects a substituted path outside the protected Gallery inventory", async () => {
  const photo = { ...required, id: "missing", kind: "image", sourcePath: "missing.webp",
    status: "unavailable", reason: "UNSUPPORTED" };
  update({ ...manifest, assets: [...manifest.assets, photo] });
  for (const path of ["src/App.tsx", "public/artworks/missing.svg", "../other.svg"]) {
    expect(await prepareRun({ ...input(), substitutions: { missing: path } })).toMatchObject({ error: { code: "ASSET" } });
  }
});

it("blocks an alias of an excluded file before writing it into work", async () => {
  const content = "excluded JPEG";
  const photo = { ...required, id: "photo", required: false, kind: "image", sourcePath: "a.jpg",
    localPath: "assets/photo.jpg", sizeBytes: content.length, sha256: sha(content), width: 1, height: 1, mimeType: "image/jpeg" };
  update({ ...manifest, assets: [...manifest.assets, photo] });
  writeFileSync(join(design, photo.localPath), content);
  writeFileSync(join(app, "src/alias.jpg"), content);
  const args = input();
  args.assetReviews.push({ ...ownAsset("photo", sha(content)), decision: "exclude" });
  args.acceptedMissing.push("photo");
  const result = await prepareRun(args);
  expect(result).toMatchObject({ status: "failed", error: { code: "TERMS", file: "work/app/src/alias.jpg" } });
  expect(existsSync(join(result.directory, "work/app/src/alias.jpg"))).toBe(false);
});

// Simulated decisions apply only to the synthetic grayscale bytes, never to the manual fixture.
it.each(["unreviewed", "excluded", "tampered", "approved"])("checks a required JPEG before sharing it (%s)", async mode => {
  const bytes = grayscaleJpeg();
  const picture = { ...required, id: "asset-1", kind: "image", usage: "img-src", sourcePath: "screens/home/photo.jpg",
    localPath: "assets/asset-1.jpg", sizeBytes: bytes.length, sha256: digest(bytes), width: 2, height: 1, mimeType: "image/jpeg" };
  const text = '<html><img src="photo.jpg"><svg><circle r="1"/></svg></html>';
  const data = structuredClone(manifest);
  Object.assign(data.assets[0], { sizeBytes: text.length, sha256: sha(text) });
  update({ ...data, assets: [...data.assets, picture] });
  writeFileSync(join(design, "screen.html"), text);
  const args = input();
  args.assetReviews[0] = { ...ownAsset("html", sha(text)), includesEmbedded: true };
  if (mode !== "unreviewed") {
    args.assetReviews.push({ ...ownAsset(picture.id, picture.sha256), decision: mode === "excluded" ? "exclude" : "use" });
  }
  if (mode === "tampered") bytes[10] ^= 1;
  writeFileSync(join(design, picture.localPath), bytes);
  const result = await prepareRun(args);
  const reference = join(result.directory, "work/reference", picture.localPath);
  if (mode === "approved") {
    expect(result.status).toBe("prepared");
    expect(digest(readFileSync(reference))).toBe(picture.sha256);
    expect(verifyInputs(root, result.runId).assetReviews).toEqual(args.assetReviews);
    bytes[10] ^= 1;
    writeFileSync(reference, bytes);
    expect(() => verifyInputs(root, result.runId)).toThrow("HASH");
    return;
  }
  const error = mode === "tampered" ? { reason: "HASH" } : { code: mode === "excluded" ? "ASSET" : "TERMS" };
  expect(result).toMatchObject({ status: "failed", error });
  expect(existsSync(reference)).toBe(false);
});

it.each(["<svg><circle r='1'/></svg>", "<style>main{color:red}</style>", '<main style="color:red">'])(
  "requires explicit embedded approval even when the HTML hash was reviewed (%s)", async body => {
    const text = "<html>" + body + "</html>";
    const data = structuredClone(manifest);
    Object.assign(data.assets[0], { sizeBytes: text.length, sha256: sha(text) });
    update(data);
    writeFileSync(join(design, "screen.html"), text);
    const args = input();
    args.assetReviews[0] = ownAsset("html", sha(text));
    expect(await prepareRun(args)).toMatchObject({ status: "failed", error: { code: "TERMS" } });
    args.assetReviews[0].includesEmbedded = true;
    const prepared = await prepareRun(args);
    expect(prepared.status).toBe("prepared");
    const anchor = readRun(join(root, "runs/codex"), prepared.runId).events.at(-1)!.inputManifestSha256!;
    expect(implementationInputs(root, prepared.runId, anchor).downloadedAssets).toBe(2);
    writeFileSync(join(prepared.directory, "work/reference/screen.html"), text.replace("html", "HTML"));
    expect(() => implementationInputs(root, prepared.runId, anchor)).toThrow("HASH");
  });

it("rejects an unlisted local image even with embedded approval", async () => {
  const text = '<html><style>main{background:url(unknown.jpg)}</style></html>';
  const data = structuredClone(manifest);
  Object.assign(data.assets[0], { sizeBytes: text.length, sha256: sha(text) });
  update(data);
  writeFileSync(join(design, "screen.html"), text);
  const args = input();
  args.assetReviews[0] = { ...ownAsset("html", sha(text)), includesEmbedded: true };
  expect(await prepareRun(args)).toMatchObject({ status: "failed", error: { code: "ASSET", reason: "UNRESOLVED" } });
});

it("requires the screenshot declaration independently of the image omission and screenshot usage review", async () => {
  const data = structuredClone(manifest);
  const preview = { ...required, required: false, id: "screenshot", kind: "screenshot", sourcePath: "screens/home/screen.png",
    localPath: "screen.png", mimeType: "image/png", width: 1, height: 1, sha256: sha("preview"), sizeBytes: 7 };
  const missing = { ...required, id: "photo", kind: "image", required: false, sourcePath: "missing.webp",
    status: "unavailable", reason: "UNSUPPORTED" };
  update({ ...data, screenshotPath: preview.localPath, assets: [...data.assets.slice(0, 2), preview, missing] });
  writeFileSync(join(design, preview.localPath), "preview");
  const args = input();
  args.acceptedMissing = ["photo"];
  const review = ownAsset("screenshot", preview.sha256);
  args.assetReviews.push(review);
  expect(await prepareRun(args)).toMatchObject({ error: { code: "CONFIRMATION_REQUIRED", file: "screenshot" } });
  review.screenshotClear = true;
  expect(await prepareRun(args)).toMatchObject({ status: "prepared" });
});

it("does not reuse decisions after the source manifest changes", async () => {
  const { AssetManifest } = await import("../src/pipeline/schema.js");
  const reviewedManifest = AssetManifest.parse(manifest);
  update({ ...manifest, screenId: "another" });
  expect(await prepareRun({ ...input(), reviewedManifest })).toMatchObject({ error: { reason: "HASH" } });
});
