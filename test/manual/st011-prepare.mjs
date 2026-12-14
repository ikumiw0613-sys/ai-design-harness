// Interactive preparation only (ST-011 / FIX-009 Phase A). Never accept or forward execution options.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { digest, galleryMock } from "../fixtures/st011-gallery/mock.ts";

const firstCard = process.argv.length === 3 && process.argv[2] === "--jpeg-first";
const withJpeg = firstCard || (process.argv.length === 3 && process.argv[2] === "--jpeg");
if ((!withJpeg && process.argv.length !== 2) || !process.stdin.isTTY || !process.stderr.isTTY) {
  console.error("対話端末で node test/manual/st011-prepare.mjs を実行してください。指定できる引数は --jpeg または --jpeg-first です。");
  process.exit(2);
}

const root = realpathSync(fileURLToPath(new URL("../../", import.meta.url)));
const target = "examples/gallery";
const sunrise = {
  name: "sunrise.jpg", width: 320, height: 160, sizeBytes: 12587,
  sha256: "feb644adf6fa94d4eefd58df3aa2d3767743118fa9e4ef639340e1b75932ceda",
};

let image;
if (withJpeg) {
  const bytes = readFileSync(new URL("../fixtures/st011-gallery/sunrise.jpg", import.meta.url));
  assert.equal(bytes.length, sunrise.sizeBytes);
  assert.equal(digest(bytes), sunrise.sha256);
  image = { ...sunrise, bytes, alt: "Sunrise over water" };
}
const { projectId, screenId, sourceUri, jpegPath, content, calls, files, fetchMock } = galleryMock(image);
const sha256 = digest(content);
const imageFile = "assets/asset-1.jpg";

// The adapter requires a nonempty value even for a local transport.
process.env.STITCH_API_KEY = randomUUID();
globalThis.fetch = fetchMock;
const { runCli } = await import("../../dist/cli.js");
const { appSnapshot, verifyInputs } = await import("../../dist/pipeline/stage.js");
const { readRun } = await import("../../dist/pipeline/records.js");
const { AssetManifest } = await import("../../dist/pipeline/schema.js");
const inventory = () => [...appSnapshot(root, target)].map(([path, f]) => [path, f.sha256]);
const before = inventory();
const controller = new AbortController();
const terminal = createInterface({ input: process.stdin, output: process.stderr });
terminal.on("SIGINT", () => controller.abort());
terminal.on("close", () => controller.abort());

let acquired;
function verifyAcquisition(artifact) {
  assert.match(artifact, /^stitch-v2-[\w-]{6}$/);
  const dir = join(root, "artifacts", artifact);
  const manifest = AssetManifest.parse(JSON.parse(readFileSync(join(dir, "asset-manifest.json"), "utf8")));
  assert.equal(manifest.screenId, screenId);
  assert.equal(manifest.stopReason, undefined);
  assert.equal(digest(readFileSync(join(dir, "screen.html"))), sha256);
  assert.deepEqual(files, withJpeg ? [sourceUri, sourceUri, jpegPath] : [sourceUri]);
  if (withJpeg) {
    const asset = manifest.assets.find(a => a.id === "asset-1");
    assert(asset && asset.kind === "image" && asset.required && asset.status === "downloaded");
    assert.equal(asset.sourcePath, jpegPath);
    assert.equal(asset.localPath, imageFile);
    assert.equal(asset.mimeType, "image/jpeg");
    assert.equal(asset.width, sunrise.width);
    assert.equal(asset.height, sunrise.height);
    assert.equal(asset.sizeBytes, sunrise.sizeBytes);
    assert.equal(asset.sha256, sunrise.sha256);
    assert.deepEqual(asset.terms, { localUse: "unknown", redistribution: "unknown" });
    const acquiredSha256 = digest(readFileSync(join(dir, imageFile)));
    assert.equal(acquiredSha256, sunrise.sha256);
    console.log(JSON.stringify({ mock: screenId, artifact, original: sunrise, acquiredSha256 }));
  }
  return manifest;
}

async function ask(message) {
  if (!acquired) acquired = verifyAcquisition(result.artifact);
  if (withJpeg && message.startsWith("【必須画像の代替】")) {
    console.error("個別 JPEG の検証には原本の採用が必要です。代替は行わず停止します。");
    return "cancel";
  }
  const answer = (await terminal.question(message, { signal: controller.signal })).trim();
  // The origin is known. Do not let a different attribution enter a prepared run.
  const origin = withJpeg ? /^(ai|unknown)\s+(all|html|asset-1|html,asset-1|asset-1,html)$/ : /^(ai|unknown)\s+(html|all)$/;
  if (message.startsWith("【出所】") && !origin.test(answer) && answer !== "cancel") {
    console.error("検証素材は AI 生成です。出所と異なる記録を避けるため中止します。");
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
console.error("CSS と SVG は HTML 内に残ります。スクリーンショットと Tailwind 設定はありません。");
if (withJpeg) console.error("FIX-009 Phase A / asset-1 はローカル作図の sunrise.jpg です。HTML と JPEG をそれぞれ確認してください。");
let result;
try {
  process.exitCode = await runCli(["design-to-code", "--target", target, "--project-id", projectId,
    "--screen-id", screenId, "--prepare-only", ...(firstCard ? ["--require-first-image", "asset-1"] : [])], {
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
  assert(acquired);
  const review = manifest.assetReviews.find(r => r.id === "html");
  assert.equal(review.includesEmbedded, true);
  assert.equal(review.origin, "ai");
  assert.equal(review.generator, "OpenAI-Codex");
  assert.equal(review.sha256, sha256);
  assert.equal(review.decision, "use");
  for (const path of ["design/screen.html", "work/reference/screen.html"]) {
    assert(manifest.files.some(f => f.path === path && f.sha256 === sha256));
  }
  if (withJpeg) {
    const photo = manifest.assetReviews.find(r => r.id === "asset-1");
    assert(photo && photo.origin === "ai" && photo.generator === "OpenAI-Codex");
    assert(photo.decision === "use" && photo.externalAI === "allowed" && photo.localUse === "allowed");
    assert.equal(photo.sha256, sunrise.sha256);
    assert.equal(photo.requiredPlacement, firstCard ? "work-01" : undefined);
    for (const path of ["design/" + imageFile, "work/reference/" + imageFile]) {
      assert(manifest.files.some(f => f.path === path && f.sha256 === sunrise.sha256));
      const stagedSha256 = digest(readFileSync(join(runs, runId, path)));
      assert.equal(stagedSha256, sunrise.sha256);
      console.log(JSON.stringify({ mock: screenId, runId, path, stagedSha256 }));
    }
  }
  assert(manifest.files.some(f => f.path === "prompt.txt" && f.sizeBytes > 0));
  console.log(JSON.stringify({ mock: screenId, runId, verified: "prepared" }));
}
