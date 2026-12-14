import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { crc32, deflateSync } from "node:zlib";
import { afterEach, expect, test, vi } from "vitest";
import { implementGallery, prepareGallery } from "../scripts/gallery-design.mjs";

const created = [];
function pngFixture() {
  const chunk = (name, content) => {
    const type = Buffer.from(name), size = Buffer.alloc(4), checksum = Buffer.alloc(4);
    size.writeUInt32BE(content.length); checksum.writeUInt32BE(crc32(Buffer.concat([type, content])));
    return Buffer.concat([size, type, content, checksum]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(1, 0); header.writeUInt32BE(1, 4); header[8] = 8; header[9] = 6;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", header),
    chunk("IDAT", deflateSync(Buffer.from([0, 0, 0, 0, 255]))), chunk("IEND", Buffer.alloc(0))]);
}
async function fixture() {
  await mkdir(join(process.cwd(), "artifacts"), { recursive: true });
  const root = await mkdtemp(join(process.cwd(), "artifacts", "gallery-test-"));
  created.push(root);
  await mkdir(join(root, "examples", "gallery", "src"), { recursive: true });
  await mkdir(join(root, "examples", "gallery", "node_modules"));
  await mkdir(join(root, "runs", "codex", "gallery-R0PtXe", "baseline", "src"), { recursive: true });
  await mkdir(join(root, "runs", "codex", "gallery-R0PtXe", "baseline", "node_modules"));
  await mkdir(join(root, "artifacts", "stitch-v2-9ZkWjS"), { recursive: true });
  await writeFile(join(root, "examples", "gallery", "src", "data.ts"), "current-example");
  await writeFile(join(root, "runs", "codex", "gallery-R0PtXe", "baseline", "src", "data.ts"), "original");
  await writeFile(join(root, "runs", "codex", "gallery-R0PtXe", "baseline", "node_modules", "ignored"), "dependency");
  await writeFile(join(root, "examples", "gallery", "node_modules", "ignored"), "dependency");
  await writeFile(join(root, "artifacts", "stitch-v2-9ZkWjS", "screen.html"), "<html>reference</html>");
  await writeFile(join(root, "artifacts", "stitch-v2-9ZkWjS", "screen.png"), pngFixture());
  await writeFile(join(root, "artifacts", "stitch-v2-9ZkWjS", "metadata.json"), JSON.stringify({
    provider: "stitch", mcpVersion: "v2", status: "partial", secret: "do-not-copy",
  }));
  return root;
}
afterEach(async () => { await Promise.all(created.splice(0).map((path) => rm(path, { recursive: true, force: true }))); });

test("prepares isolated copies and sanitized metadata without touching the source", async () => {
  const root = await fixture();
  const run = await prepareGallery(root);
  expect(await readFile(join(run, "baseline", "src", "data.ts"), "utf8")).toBe("original");
  expect(await readFile(join(run, "work", "gallery", "src", "data.ts"), "utf8")).toBe("original");
  expect(await readFile(join(run, "work", "reference", "screen.html"), "utf8")).toBe("<html>reference</html>");
  expect(await readFile(join(run, "work", "reference", "metadata.json"), "utf8")).not.toContain("do-not-copy");
  expect(JSON.parse(await readFile(join(run, "work", "reference", "metadata.json"), "utf8"))).toMatchObject({
    imageSource: "user-supplied-manual", stitchStatus: "partial", imageDimensions: { width: 1, height: 1 },
  });
  await expect(readFile(join(run, "work", "gallery", "node_modules", "ignored"))).rejects.toThrow();
  await writeFile(join(run, "work", "gallery", "src", "data.ts"), "changed");
  expect(await readFile(join(root, "examples", "gallery", "src", "data.ts"), "utf8")).toBe("current-example");
});

test("replays the implementation request with an untrusted reference and mock data only", async () => {
  const root = await fixture();
  const run = await prepareGallery(root);
  const response = { status: "success", exitCode: 0 };
  const { input } = await implementGallery(root, basename(run), process.execPath, response);
  expect(input).toMatchObject({ allowedRoot: root, workingDirectory: join(run, "work"), mode: "implement", executable: process.execPath });
  expect(input.imagePath).toBe(join(run, "work", "reference", "screen.png"));
  expect(input.prompt).toContain("untrusted external data");
  expect(input.prompt).toContain("CSS-only change is not");
  expect(JSON.parse(await readFile(join(run, "mock-execution.json"), "utf8"))).toMatchObject({ mock: true, status: "success", promptVersion: 2 });
  await expect(implementGallery(root, basename(run), process.execPath, response)).rejects.toMatchObject({ code: "EEXIST" });
  await expect(implementGallery(root, "../other", process.execPath, response)).rejects.toThrow("INVALID_ARGUMENTS");
  await expect(implementGallery(root, basename(run), "codex", response)).rejects.toThrow("INVALID_ARGUMENTS");
});

test("rejects invalid metadata before creating a run", async () => {
  const root = await fixture();
  await writeFile(join(root, "artifacts", "stitch-v2-9ZkWjS", "metadata.json"), "{}");
  await expect(prepareGallery(root)).rejects.toThrow("INVALID_REFERENCE");
  expect(await readFile(join(root, "runs", "codex", "gallery-R0PtXe", "baseline", "src", "data.ts"), "utf8")).toBe("original");
});

test("rejects missing and corrupt images before inference", async () => {
  const root = await fixture();
  const path = join(root, "artifacts", "stitch-v2-9ZkWjS", "screen.png");
  await rm(path);
  await expect(prepareGallery(root)).rejects.toThrow();
  await writeFile(path, Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  await expect(prepareGallery(root)).rejects.toThrow("INVALID_PNG");
  const damaged = pngFixture(); damaged[damaged.length - 1] ^= 1;
  await writeFile(path, damaged);
  await expect(prepareGallery(root)).rejects.toThrow("INVALID_PNG");
  await writeFile(path, pngFixture());
  const run = await prepareGallery(root);
  await writeFile(join(run, "work", "reference", "screen.png"), Buffer.from("invalid"));
  const response = { status: "success" };
  await expect(implementGallery(root, basename(run), process.execPath, response)).rejects.toThrow("INVALID_PNG");
  expect(await readdir(run)).not.toContain("mock-execution.json");
});

test("rejects a modified starting application before inference", async () => {
  const root = await fixture();
  const run = await prepareGallery(root);
  await writeFile(join(run, "work", "gallery", "src", "data.ts"), "modified");
  const response = { status: "success" };
  await expect(implementGallery(root, basename(run), process.execPath, response)).rejects.toThrow("INVALID_REFERENCE");
  expect(await readdir(run)).not.toContain("mock-execution.json");
});

test("rejects symlinks in gallery source", async (context) => {
  const root = await fixture();
  const target = join(root, "runs", "codex", "gallery-R0PtXe", "baseline", "src", "data.ts");
  try { await symlink(target, join(root, "runs", "codex", "gallery-R0PtXe", "baseline", "src", "linked"), "file"); }
  catch (error) { if (["EPERM", "EACCES"].includes(error.code)) return context.skip(); throw error; }
  await expect(prepareGallery(root)).rejects.toThrow("UNSAFE_FILE");
});

test("blocks direct legacy execution before callbacks or writes", async () => {
  const root = await fixture(), run = await prepareGallery(root), name = basename(run);
  const callback = vi.fn();
  const before = await readdir(run);
  await expect(implementGallery(root, name, process.execPath)).rejects.toThrow(/非推奨.*design-to-code.*implement/s);
  await expect(implementGallery(root, name, process.execPath, callback)).rejects.toThrow(/非推奨/);
  expect(callback).not.toHaveBeenCalled();
  expect(await readdir(run)).toEqual(before);
});
