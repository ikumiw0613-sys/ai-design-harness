// Offline Chromium regression test. Only generated JPEG bytes are used here.
import assert from "node:assert/strict";
import { cpSync, mkdtempSync, mkdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { digest, grayscaleJpeg } from "../fixtures/st011-gallery/mock.ts";
import { captureContainer } from "../../dist/pipeline/validate.js";
import { conditions } from "../../dist/pipeline/capture.js";
import { appSnapshot } from "../../dist/pipeline/stage.js";

const [dockerExecutable, imageId] = process.argv.slice(2);
assert.match(imageId, /^sha256:[a-f0-9]{64}$/);
const root = realpathSync(fileURLToPath(new URL("../../", import.meta.url)));
const dir = mkdtempSync(join(realpathSync(tmpdir()), "gallery-image-"));
try {
  const app = join(dir, "work/app");
  mkdirSync(app, { recursive: true });
  for (const name of ["src", "public", "index.html", "tsconfig.json", "vite.config.ts", "package.json", "pnpm-lock.yaml"]) {
    cpSync(join(root, "examples/gallery", name), join(app, name), { recursive: true });
  }
  const files = appSnapshot(dir, "work/app");
  const source = files.get("src/App.tsx").bytes.toString();
  const jpeg = grayscaleJpeg();
  const put = (path, bytes) => files.set(path, { bytes, sha256: digest(bytes), sensitive: false });
  put("src/approved.jpg", jpeg);
  const run = captureContainer(root, dir, { dockerExecutable, imageId });
  assert(run);
  const img = '<img src={work.image} alt="" loading="lazy" />';
  assert(source.includes(img));
  for (const [name, expression, style] of [
    ["correct", 'work.id === "01" ? photo : work.image'],
    ["copy-only", "work.image"],
    ["different", '"/artworks/field-notes.svg"'],
    ["wrong-card", 'work.id === "02" ? photo : work.image'],
    ["broken", '"/none.jpg"'],
    ["hidden", "photo", "opacity: 0"],
    ["mobile-hidden", "photo", "display: innerWidth < 500 ? 'none' : 'block'"],
  ]) {
    const markup = '<img src={' + expression + '} alt="approved" style={{' + (style ?? "") + '}} />';
    put("src/App.tsx", Buffer.from('import photo from "./approved.jpg";\n' + source.replace(img, markup)));
    const result = await run(files, JSON.stringify({ ...conditions, verifyFirstCard: true }));
    assert.equal(result.check.status, "passed");
    const { shots } = JSON.parse(result.output);
    assert.equal(shots.length, 2);
    for (const { name: view, image } of shots) {
      assert(image.position);
      assert.equal(image.loaded, name !== "broken");
      const expected = name === "correct" || (name === "mobile-hidden" && view === "desktop");
      assert.equal(image.visible && image.loaded && image.sha256 === digest(jpeg), expected, name + " " + view);
    }
    console.log(name, "OK");
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}
