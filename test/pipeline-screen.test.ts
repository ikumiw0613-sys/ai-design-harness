import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { collectAssets, resolveAssetPath } from "../src/pipeline/assets.js";
import { AssetManifest } from "../src/pipeline/schema.js";
import { acquireScreen } from "../src/pipeline/screen.js";

const html = "<html><main>作品一覧</main></html>";
const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACklEQVR4nGMAAQAABQABDQottAAAAABJRU5ErkJggg==";
const node = { id: "one", sourceType: "SCREEN", sourceUri: "screens/one/index.html" };
const reuse = { mode: "reuse", projectId: "123", screenId: "one" } as const;
const generate = { mode: "generate", projectId: "123", prompt: "gallery", dedicatedProject: true,
  confirmScreen: async () => "one" } as const;
let outputDirectory: string;
beforeEach(() => { outputDirectory = mkdtempSync(join(process.cwd(), ".screen-test-")); });
afterEach(() => { rmSync(outputDirectory, { recursive: true, force: true }); });

function fixture(asset?: (path: string) => object) {
  const calls: string[] = [];
  const files: string[] = [];
  const canvas: object[] = [node];
  const entry: Record<string, unknown> = { path: node.sourceUri, mimeType: "text/html",
    content: html, contentSizeBytes: String(Buffer.byteLength(html)) };
  const tool = (name: string, required: string[]) => ({ name, inputSchema: { type: "object", required,
    properties: Object.fromEntries(required.map(k => [k, { type: k === "paths" ? "array" : "string" }])) } });
  const fetch: typeof globalThis.fetch = async (_, init) => {
    const { id, method, params } = JSON.parse(String(init?.body));
    const reply = (result: object) => Response.json({ jsonrpc: "2.0", id, result });
    if (method === "initialize") return reply({ protocolVersion: "2025-06-18", capabilities: { tools: {} } });
    if (method === "notifications/initialized") return new Response(null, { status: 202 });
    if (method === "tools/list") return reply({ tools: [
      tool("project_list", []), tool("canvas_list", ["projectId"]), tool("file_get", ["projectId", "paths"]),
      tool("conversation_send_message", ["projectId", "text"]),
    ] });
    calls.push(params.name);
    switch (params.name) {
      case "project_list": return reply({ structuredContent: { projects: [{ projectId: "123" }] } });
      case "canvas_list": return reply({ structuredContent: { canvasNodes: canvas } });
      case "conversation_send_message": return reply({ structuredContent: { accepted: true } });
      case "file_get": {
        const path = params.arguments.paths[0];
        files.push(path);
        if (asset && path !== node.sourceUri) {
          const item = asset(path);
          return item instanceof Response ? item : reply({ structuredContent: { fileEntries: [item] } });
        }
        return reply({ structuredContent: { fileEntries: [path.endsWith(".png")
          ? { path, mimeType: "image/png", content: png } : entry] } });
      }
      default: throw new Error("unexpected tool");
    }
  };
  return { calls, files, canvas, entry, options: { fetch, outputDirectory, env: { STITCH_API_KEY: "unit-test-only" } } };
}

it("returns verified UTF-8 HTML, origin and an optional missing screenshot", async () => {
  const mock = fixture();
  const result = await acquireScreen(reuse, mock.options);
  if (result.status !== "partial") throw new Error("expected partial");
  const { bundle } = result;
  expect(bundle).toMatchObject({ provider: "stitch", projectId: "123", screenId: "one", sourceHtmlPath: node.sourceUri });
  expect(readFileSync(join(result.directory, bundle.htmlPath), "utf8")).toBe(html);
  expect(bundle.assets[0]).toMatchObject({ sha256: createHash("sha256").update(html).digest("hex"),
    sizeBytes: Buffer.byteLength(html), status: "downloaded" });
  expect(bundle.assets[1]).toMatchObject({ required: false, status: "unavailable", reason: "NOT_ADVERTISED" });
  expect(mock.calls).not.toContain("conversation_send_message");
});

it("uses only the selected screen's verified PNG", async () => {
  const mock = fixture();
  mock.canvas[0] = { ...node, screenshotUri: "screens/one/view.png" };
  expect(await acquireScreen(reuse, mock.options)).toMatchObject({ status: "complete",
    bundle: { screenshotPath: "screen.png", assets: [{}, { width: 1, height: 1, status: "downloaded" }] } });
});

it("blocks a different screen's advertised image", async () => {
  const mock = fixture();
  mock.canvas[0] = { ...node, screenshotUri: "screens/two/view.png" };
  expect(await acquireScreen(reuse, mock.options)).toMatchObject({ status: "partial",
    bundle: { assets: [{}, { status: "blocked" }] } });
  expect(mock.files).toEqual([node.sourceUri]);
});

it.each(["project", "id", "duplicate", "shared-path"])("stops before file_get for %s mismatch", async kind => {
  const mock = fixture();
  if (kind === "project") mock.canvas[0] = { ...node, projectId: "999" };
  if (kind === "id") mock.canvas[0] = { ...node, id: "other" };
  if (kind === "duplicate") mock.canvas.push(node);
  if (kind === "shared-path") mock.canvas.push({ ...node, id: "two" });
  expect(await acquireScreen(reuse, mock.options)).toMatchObject({ status: "failed", error: { phase: "fetching" } });
  expect(mock.files).toEqual([]);
});

it.each([{ path: "different.html" }, { content: undefined }, { mimeType: "text/plain" }, { contentSizeBytes: "1" }])(
  "stops before screenshot on invalid HTML %j", async override => {
    const mock = fixture();
    mock.canvas[0] = { ...node, screenshotUri: "screens/one/view.png" };
    Object.assign(mock.entry, override);
    expect(await acquireScreen(reuse, mock.options)).toMatchObject({ status: "failed", error: { code: "RESPONSE" } });
    expect(mock.files).toEqual([node.sourceUri]);
  });

it("requires explicit ID confirmation on resume without regenerating", async () => {
  const mock = fixture();
  mock.canvas.length = 0;
  const pending = await acquireScreen(generate, mock.options);
  if (pending.status !== "pending" || !pending.run) throw new Error("expected pending");
  const resume = { mode: "resume", run: pending.run, projectId: "123", dedicatedProject: true,
    confirmScreen: async () => "other" } as const;
  mock.canvas.push(node, { ...node, id: "other", sourceUri: "other.html" });
  expect(await acquireScreen(resume, mock.options)).toMatchObject({ error: { code: "AMBIGUOUS" } });
  mock.canvas.pop();
  expect(await acquireScreen(resume, mock.options)).toMatchObject({ error: { code: "CONFIRMATION_REQUIRED" } });
  expect(mock.files).toEqual([]);
  expect(await acquireScreen({ ...resume, confirmScreen: generate.confirmScreen }, mock.options)).toMatchObject({ status: "partial" });
  expect(mock.calls.filter(name => name === "conversation_send_message")).toHaveLength(1);
});

// A minimal, constant grayscale JPEG (same marker layout as the probe fixtures).
function photo(path: string) {
  const table = (id: number) => Buffer.concat([Buffer.from([255, 196, 0, 20, id, 1]), Buffer.alloc(16)]);
  const bytes = Buffer.concat([Buffer.from("ffd8ffdb004300", "hex"), Buffer.alloc(64, 1),
    Buffer.from("ffc0000b080001000201011100", "hex"), table(0), table(16), Buffer.from("ffda0008010100003f003fffd9", "hex")]);
  return { path, mimeType: "image/jpeg", data: bytes.toString("base64"), contentSizeBytes: String(bytes.length) };
}

async function page(body: string, asset = (path: string): object => photo(path)) {
  const mock = fixture(asset);
  const content = "<html>" + body + "</html>";
  Object.assign(mock.entry, { content, contentSizeBytes: String(Buffer.byteLength(content)) });
  const screen = await acquireScreen(reuse, mock.options);
  if (screen.status !== "partial") throw new Error("fixture failed");
  mock.files.length = 0;
  return { ...mock, screen, collect: () => collectAssets(screen, mock.options) };
}

it("resolves project references without local path resolution", () => {
  expect(resolveAssetPath(node.sourceUri, "../../images/new.jpeg")).toBe("images/new.jpeg");
  for (const ref of ["../../../file.jpg", "/abs.jpg", "C:/x.jpg", "\\\\server\\x.jpg", "//host/x",
    "%2e%2e/a.jpg", "%zz", "x\n.jpg", "https://host/a.jpg", "x.jpg?key=secret", "a/../CON.jpg"]) {
    expect(resolveAssetPath(node.sourceUri, ref)).toBeUndefined();
  }
});

it("collects a dynamic picture and config only once and verifies the persisted manifest", async () => {
  const js = "throw new Error('must not run')";
  const p = await page(
    '<!-- <img src="fake.jpg"> --><script>const s = \'<img src="fake.jpg">\'</script>' +
    '<picture><source srcset="../../art/blue.jpeg 1x, ./other.JPG 2x">' +
    '<IMG title="a > b" src="../../art/blue.jpeg" srcset="other.JPG 2x"></picture>' +
    '<style>.a { background-image:url("../../art/blue.jpeg") }</style>' +
    '<script src="../../theme/tailwind.config.js"></script>',
    path => path.endsWith(".js") ? { path, mimeType: "text/javascript", content: js } : photo(path));
  const { manifest } = await p.collect();
  expect(p.files).toEqual([node.sourceUri, "art/blue.jpeg", "screens/one/other.JPG", "theme/tailwind.config.js"]);
  const saved = readFileSync(join(p.screen.directory, "asset-manifest.json"), "utf8");
  expect(AssetManifest.parse(JSON.parse(saved))).toEqual(manifest);
  const [first, second, config] = manifest.assets.slice(2);
  expect(first).toMatchObject({ status: "downloaded", width: 2, height: 1, required: true, terms: { localUse: "unknown" } });
  expect(first.references).toHaveLength(3);
  expect(second.references).toHaveLength(2);
  expect(config).toMatchObject({ required: true, kind: "design-config", status: "downloaded" });
  expect(readFileSync(join(p.screen.directory, config.localPath!), "utf8")).toBe(js);
  expect(saved).not.toContain(photo("").data);
  expect(saved).not.toContain(js);
  expect(saved).not.toContain(p.options.env.STITCH_API_KEY);
  await expect(p.collect()).rejects.toThrow();
});

it("never sends external or unverified paths, or persists raw references", async () => {
  const p = await page('<img src="https://remote.invalid/a.jpg?sig=private"><img src="../../%2e%2e/b.jpg">' +
    '<img src="data:image/jpeg;base64,private"><img src="art.webp"><svg></svg>' +
    '<link rel="stylesheet" href="site.css"><link rel="icon" href="logo.ico">' +
    '<style>@font-face{src:url(abc.woff2)}</style>');
  const result = await p.collect();
  expect(result.status).toBe("failed");
  expect(p.calls).not.toContain("conversation_send_message");
  expect(p.files).toEqual([]);
  expect(JSON.stringify(result)).not.toMatch(/private|remote\.invalid|base64/);
  expect(result.manifest.assets.map(a => a.usage)).toEqual(expect.arrayContaining(
    ["data-uri", "inline-svg", "stylesheet", "icon-link", "css-font"]));
});

it("reports optional or undecided missing resources for review", async () => {
  const p = await page('<link href="https://fonts.googleapis.com/css" rel="stylesheet"><div style="background:url(foo.png)">');
  const result = await p.collect();
  expect(result.status).toBe("needs-review");
  expect(result.manifest.assets.at(-1)?.needsDecision).toBe(true);
  expect(p.files).toEqual([]);
});

it.each([{ mimeType: "image/png" }, { data: "AAAA", contentSizeBytes: "3" }, { path: "wrong.jpg" }])(
  "preserves good files when the next entry is invalid %j", async fields => {
    const p = await page('<img src="valid.jpg"><img src="bad.jpg">', path =>
      path.endsWith("bad.jpg") ? { ...photo(path), ...fields } : photo(path));
    const result = await p.collect();
    expect(result.status).toBe("failed");
    const [good, bad] = result.manifest.assets.slice(2);
    expect(bad).toMatchObject({ status: "failed", reason: "INVALID" });
    expect(createHash("sha256").update(readFileSync(join(p.screen.directory, good.localPath!))).digest("hex")).toBe(good.sha256);
  });

it("stops before connecting when discovery exceeds 50 assets", async () => {
  const p = await page(Array.from({ length: 51 }, (_, i) => '<img src="' + i + '.jpg">').join(""));
  expect((await p.collect()).manifest.stopReason).toBe("LIMIT");
  expect(p.files).toEqual([]);
});

it.each(["size", "timeout", "config"])("stops additional requests on %s", async kind => {
  const first = kind === "config" ? '<script src="tailwind.config.js"></script>' : '<img src="a.jpg">';
  const p = await page(first + '<img src="b.jpg">', path => kind === "timeout" ? new Response(null, { status: 504 })
    : kind === "config" ? { path, mimeType: "text/javascript", content: "a".repeat(262145) }
    : { ...photo(path), contentSizeBytes: "10485761" });
  const result = await p.collect();
  expect(result.manifest.stopReason).toBe(kind === "timeout" ? "TIMEOUT" : "LIMIT");
  expect(result.manifest.assets.at(-1)?.status).toBe("blocked");
  expect(p.files).toHaveLength(2);
});

it("honors the five-minute deadline before starting a request", async () => {
  const p = await page('<img src="a.jpg">');
  const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(AbortSignal.abort());
  try {
    expect((await p.collect()).manifest.stopReason).toBe("TIMEOUT");
    expect(timeout).toHaveBeenCalledWith(300000);
    expect(p.files).toEqual([]);
  } finally { timeout.mockRestore(); }
});

it("refuses a changed HTML file and pre-existing asset directory", async () => {
  const p = await page('<img src="a.jpg">');
  mkdirSync(join(p.screen.directory, "assets"));
  await expect(p.collect()).rejects.toThrow();
  writeFileSync(join(p.screen.directory, "screen.html"), "changed");
  await expect(p.collect()).rejects.toThrow("INVALID_SCREEN");
  expect(p.files).toEqual([]);
});

it("checks the current project HTML before requesting any referenced file", async () => {
  const p = await page('<img src="a.jpg">');
  p.entry.content = "<html>changed</html>";
  expect((await p.collect()).manifest.stopReason).toBe("INTEGRITY");
  expect(p.files).toEqual([node.sourceUri]);
});

it("stops on oversized streamed responses and retains the previous image", async () => {
  const chunk = new Uint8Array(1024 * 1024);
  const p = await page('<img src="a.jpg"><img src="large.jpg"><img src="b.jpg">', path => {
    if (!path.endsWith("large.jpg")) return photo(path);
    let sent = 0;
    return new Response(new ReadableStream({
      pull(controller) {
        if (sent++ < 31) controller.enqueue(chunk);
        else controller.close();
      },
    }), { headers: { "content-type": "application/json" } });
  });
  const { manifest } = await p.collect();
  expect(manifest.stopReason).toBe("LIMIT");
  expect(manifest.assets.slice(2).map(a => a.status)).toEqual(["downloaded", "failed", "blocked"]);
  expect(p.files).toHaveLength(3);
});

it("rejects a signed reference in config without saving its value", async () => {
  const p = await page('<script src="tailwind.config.js"></script>', path => ({
    path, mimeType: "application/javascript", content: 'const url = "https://invalid/?X-Goog-Signature=private";',
  }));
  const result = await p.collect();
  expect(result.status).toBe("failed");
  expect(result.manifest.assets.at(-1)?.localPath).toBeUndefined();
  expect(JSON.stringify(result)).not.toContain("private");
});
