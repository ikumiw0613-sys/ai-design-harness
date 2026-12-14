import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { probeGalleryAsset } from "../src/providers/stitch.ts";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  checkStitchProject, describeStitchTools, generateStitchDesignV1 as generateStitchDesign,
  generateStitchDesign as generateV2, fetchStitchV2Screen, inspectStitchTools, inspectStitchV2Canvas, inspectStitchV2File,
  inspectStitchV2Schemas, listStitchV2Screens, resumeStitchV2,
} from "../src/providers/stitch.ts";
import { loadStitchSdk } from "../src/tools/stitch-sdk-loader.ts";

const env = { STITCH_API_KEY: "test-only-key", STITCH_PROJECT_ID: "123" };
const prompt = "Design a gallery.";
const screenName = "projects/123/screens/first";
const html = "<!doctype html><title>Gallery</title>";
const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACklEQVR4nGMAAQAABQABDQottAAAAABJRU5ErkJggg==";

function mockV2({ image = true, wait = false, multiple = false, extraRequired = false, timeout = false, imageError = false, existing = false, canvasNodes, fileReply, allowedAsset } = {}) {
  const calls = [];
  const schema = (name, fields, required = fields) => ({
    name, inputSchema: { type: "object", properties: Object.fromEntries(fields.map((field) =>
      [field, { type: field === "paths" ? "array" : "string" }])), required },
  });
  const old = { id: "old", sourceType: "SCREEN", sourceUri: "screens/old/index.html" };
  const fresh = {
    id: "fresh", sourceType: "SCREEN", sourceUri: "screens/fresh/index.html",
    ...(image ? { screenshotUri: "screens/fresh/screen.png" } : {}),
  };
  let generated = existing;
  return {
    calls,
    ready: () => { wait = false; },
    fetch: async (url, init) => {
      assert.equal(url, "https://stitch.googleapis.com/mcp/v2");
      assert.equal(init.redirect, "error");
      const request = JSON.parse(init.body);
      const json = (result) => Response.json({ jsonrpc: "2.0", id: request.id, result });
      if (request.method === "initialize") return json({ protocolVersion: "2025-06-18", capabilities: { tools: {} } });
      if (request.method === "notifications/initialized") return new Response(null, { status: 202 });
      if (request.method === "tools/list") return json({ tools: [
        schema("project_list", []), schema("canvas_list", ["project_id"]),
        schema("conversation_send_message", ["projectId", "text"], extraRequired ? ["projectId", "text", "threadId"] : undefined),
        schema("file_get", ["projectId", "paths"]),
      ] });
      const { name, arguments: args } = request.params;
      calls.push(name);
      let result;
      switch (name) {
        case "project_list":
          result = { projects: [{ projectId: "123", projectType: "DESIGN_V2" }] };
          break;
        case "canvas_list":
          assert.deepEqual(args, { project_id: "123" });
          result = canvasNodes === undefined ? { nodes: generated && !wait
            ? [old, fresh, ...(multiple ? [{ ...fresh, id: "other", sourceUri: "other.html" }] : [])] : [old] }
            : { canvasNodes };
          break;
        case "conversation_send_message":
          assert.deepEqual(args, { projectId: "123", text: prompt });
          assert.equal(generated, false);
          generated = true;
          if (timeout) return new Response(null, { status: 504 });
          result = { responseText: "accepted" };
          break;
        case "file_get":
          assert.equal(args.projectId, "123");
          assert.ok(args.paths.every((path) => path.startsWith("screens/fresh/") || path === allowedAsset
            || (Array.isArray(allowedAsset) && allowedAsset.includes(path))));
          if (imageError && args.paths[0].endsWith(".png")) return new Response(null, { status: 503 });
          if (fileReply) return json(fileReply(args.paths[0]));
          result = { files: args.paths.map((path) => ({ path, content: path.endsWith(".png") ? png : html,
            mimeType: path.endsWith(".png") ? "image/png" : "text/html" })) };
          break;
        default: assert.fail("Unexpected tool");
      }
      return json({ structuredContent: result });
    },
  };
}

// 2x1 grayscale JPEG with one constant block and single-symbol DC/AC tables.
function heroJpeg(width = 2, height = 1) {
  const header = Buffer.from("ffc0000b080000000001011100", "hex");
  header.writeUInt16BE(height, 5);
  header.writeUInt16BE(width, 7);
  const table = (id) => Buffer.concat([Buffer.from([0xff, 0xc4, 0, 20, id, 1]), Buffer.alloc(16)]);
  return Buffer.concat([Buffer.from("ffd8ffdb004300", "hex"), Buffer.alloc(64, 1), header,
    table(0), table(16), Buffer.from("ffda0008010100003f003fffd9", "hex")]);
}

test("asset probe reads only the matching screen and one fixed project asset", async () => {
  for (const target of ["hero", "tailwind"]) {
    const path = target === "hero" ? "images/hero_curated_ceramic.jpg" : "design-systems/creative-gallery/tailwind.config.js";
    const page = '<img src="../../' + path + '">';
    const hash = createHash("sha256").update(page).digest("hex");
    const data = target === "hero" ? heroJpeg()
      : Buffer.from("throw new Error('never execute');");
    const mock = mockV2({ existing: true, allowedAsset: path, fileReply: (requested) => ({ structuredContent: { fileEntries: [
      requested === path ? { path, mimeType: target === "hero" ? "image/jpeg" : "text/javascript",
        ...(target === "hero" ? { data: data.toString("base64") } : { content: data.toString() }), contentSizeBytes: String(data.length) }
        : { path: requested, mimeType: "text/html", content: page },
    ] } }) });
    // Six JSON bodies (initialize, tools, projects, canvas, HTML and asset), each exactly 1 KiB.
    const fetch = async (...args) => {
      const response = await mock.fetch(...args);
      if (!response.body) return response;
      const padded = Buffer.alloc(1024, 32);
      padded.set(await response.bytes());
      return new Response(padded, { headers: response.headers });
    };
    const result = await probeGalleryAsset("fresh", hash, target, { env, fetch, sessionLimitBytes: 6 * 1024 });
    assert.deepEqual(mock.calls, ["project_list", "canvas_list", "file_get", "file_get"]);
    assert.deepEqual(result, { target, path, fileList: false, bytes: data.length, sha256: createHash("sha256").update(data).digest("hex"),
      ...(target === "hero" ? { width: 2, height: 1 } : {}) });
    await assert.rejects(probeGalleryAsset("fresh", hash, target, { env, fetch, sessionLimitBytes: 6 * 1024 - 1 }),
      { code: "RESPONSE", details: { reason: "TOTAL_BODY_LIMIT", tool: "file_get", httpStatus: 200 } });
  }
});

test("asset probe rejects mismatched paths, wrong MIME, invalid JPEG and size mismatch without logging content", async () => {
  const path = "images/hero_curated_ceramic.jpg";
  const page = '<img src="../../' + path + '">';
  const hash = createHash("sha256").update(page).digest("hex");
  const jpeg = heroJpeg();
  for (const override of [{ path: "other.jpg" }, { mimeType: "text/html" }, { data: "bad" }, { contentSizeBytes: "1" },
    { contentSizeBytes: undefined }, { data: jpeg.toString("base64") + "\n" }, { data: heroJpeg(0).toString("base64") },
    { data: heroJpeg(8000, 8000).toString("base64") }, { data: Buffer.alloc(jpeg.length).toString("base64") },
    { data: jpeg.subarray(0, -2).toString("base64"), contentSizeBytes: String(jpeg.length - 2) }]) {
    const events = [];
    const mock = mockV2({ existing: true, allowedAsset: path, fileReply: (requested) => ({ structuredContent: { fileEntries: [
      requested === path ? { path, mimeType: "image/jpeg", data: jpeg.toString("base64"),
        contentSizeBytes: String(jpeg.length), ...override }
        : { path: requested, mimeType: "text/html", content: page },
    ] } }) });
    await assert.rejects(probeGalleryAsset("fresh", hash, "hero", { env, fetch: mock.fetch,
      onDiagnostic: (data) => events.push(data) }), { code: "RESPONSE" });
    assert.equal(events.at(-1).stage, "hero");
    assert.doesNotMatch(JSON.stringify(events), /other\.jpg|test-only-key|<img|\/9j/);
  }
});

test("explicit hero save writes only decoded data under a fresh artifacts directory", async () => {
  const path = "images/hero_curated_ceramic.jpg";
  const page = '<img src="../../' + path + '">';
  const jpeg = heroJpeg();
  const mock = mockV2({ existing: true, allowedAsset: path, fileReply: (requested) => ({ structuredContent: { fileEntries: [
    requested === path ? { path, mimeType: "image/jpeg", contentSizeBytes: String(jpeg.length), data: jpeg.toString("base64"),
      etag: "private", resourceUri: "https://example.invalid/private" }
      : { path: requested, mimeType: "text/html", content: page },
  ] } }) });
  const base = fileURLToPath(new URL("../artifacts/", import.meta.url));
  await mkdir(base, { recursive: true });
  const result = await probeGalleryAsset("fresh", createHash("sha256").update(page).digest("hex"), "hero",
    { env, fetch: mock.fetch, save: true });
  assert.match(result.savedPath, /^artifacts[\\/]stitch-hero-[a-zA-Z0-9]{6}[\\/]hero_curated_ceramic\.jpg$/);
  const dir = join(base, result.savedPath.split(/[\\/]/)[1]);
  try {
    assert.deepEqual(await readFile(join(dir, "hero_curated_ceramic.jpg")), jpeg);
    assert.equal(result.sha256, createHash("sha256").update(jpeg).digest("hex"));
    assert.doesNotMatch(JSON.stringify(result), /private|test-only-key|\/9j/);
    assert.deepEqual(mock.calls, ["project_list", "canvas_list", "file_get", "file_get"]);
  } finally {
    await rm(dir, { recursive: true });
  }
});

test("gallery batch verifies and saves eight fixed assets, retaining valid files on partial failure", async (t) => {
  const paths = ["images/hero_curated_ceramic.jpg", "images/work_brutalist_arch.jpg", "images/work_botanical_print.jpg",
    "images/work_glass_vessel.jpg", "images/work_textile_weave.jpg", "images/work_type_specimen.jpg",
    "images/work_bronze_sculpture.jpg", "design-systems/creative-gallery/tailwind.config.js"];
  const page = paths.map((path) => 'src="../../' + path + '"').join(" ");
  const hash = createHash("sha256").update(page).digest("hex");
  const base = fileURLToPath(new URL("../artifacts/", import.meta.url));
  await mkdir(base, { recursive: true });
  for (const [failures, status] of [[0, "complete"], [1, "partial"], [8, "failed"]]) {
    const jpeg = heroJpeg();
    const config = "throw new Error('must never execute');";
    const mock = mockV2({ existing: true, allowedAsset: paths, fileReply: (path) => {
      const index = paths.indexOf(path);
      const entry = index < 0 ? { path, mimeType: "text/html", content: page }
        : index === 7 ? { path, content: config, mimeType: "text/javascript" }
        : { path, mimeType: "image/jpeg", data: jpeg.toString("base64"), contentSizeBytes: String(jpeg.length) };
      if (index >= 0 && (index === 2 && failures || failures === 8)) entry.contentSizeBytes = "0";
      return { structuredContent: { fileEntries: [{ ...entry, resourceUri: "https://example.invalid/private" }] } };
    } });
    const result = await probeGalleryAsset("fresh", hash, "all", { env, save: true, fetch: mock.fetch });
    assert.match(result.manifestPath, /^artifacts[\\/]stitch-gallery-[a-zA-Z0-9]{6}[\\/]asset-manifest\.json$/);
    const dir = join(base, result.manifestPath.split(/[\\/]/)[1]);
    t.after(() => rm(dir, { recursive: true, force: true }));
    const json = await readFile(join(dir, "asset-manifest.json"), "utf8");
    assert.doesNotMatch(json, /example.invalid|test-only-key|must never execute|\/9j/);
    const manifest = JSON.parse(json);
    assert.equal(manifest.status, status);
    assert.equal(result.status, status);
    assert.equal(result.saved, 8 - failures);
    assert.equal(result.missing.length, failures);
    assert.deepEqual(manifest.assets.map((a) => a.path), paths);
    assert.deepEqual(mock.calls, ["project_list", "canvas_list", ...Array(9).fill("file_get")]);
    let total = 0;
    for (const asset of manifest.assets) {
      assert.equal(asset.usageTerms, "unverified");
      if (asset.status === "failed") {
        assert.equal(asset.reason, "SIZE_MISMATCH");
        continue;
      }
      const bytes = await readFile(join(dir, asset.localPath));
      const photo = asset.path.endsWith(".jpg");
      assert.deepEqual(bytes, photo ? jpeg : Buffer.from(config));
      assert.deepEqual(asset.dimensions, photo ? { width: 2, height: 1 } : null);
      assert.equal(asset.bytes, bytes.length);
      assert.equal(asset.sha256, createHash("sha256").update(bytes).digest("hex"));
      total += bytes.length;
    }
    assert.equal(manifest.totalBytes, total);
  }
});

async function unknownHero(fields) {
  const path = "images/hero_curated_ceramic.jpg";
  const page = '<img src="../../' + path + '">';
  const hash = createHash("sha256").update(page).digest("hex");
  const events = [];
  const mock = mockV2({ existing: true, allowedAsset: path, fileReply: (requested) => ({ structuredContent: { fileEntries: [
    requested === path ? { path, ...fields } : { path: requested, mimeType: "text/html", content: page },
  ] } }) });
  await assert.rejects(probeGalleryAsset("fresh", hash, "hero", { env, fetch: mock.fetch,
    onDiagnostic: (event) => events.push(event) }), (error) => error.details.reason === "UNVERIFIED_FILE_ENTRY");
  assert.equal(events.at(-2).fileEntries, undefined);
  assert.equal(events.at(-1).matchingPath, true);
  return events.at(-1);
}

test("hero diagnostics describe nested content and byte candidates without disclosing values", async () => {
  const event = await unknownHero({ payload: { href: "https://example.invalid/private?signature=hidden",
    bytes: png, parts: [null, false, { pixels: [255, 0, 42, 70] }] }, apiKey: env.STITCH_API_KEY,
    [env.STITCH_API_KEY]: "hidden", mimeType: "image/jpeg", etag: "private" });
  const field = (obj, name) => obj.fields.find((f) => f.name === name).shape;
  const payload = field(event.fileEntries.shape.items[0], "payload");
  assert.equal(field(payload, "href").urlLike, true);
  assert.deepEqual(field(payload, "bytes"), { type: "string", length: png.length, urlLike: false, binaryCandidate: true });
  const parts = field(payload, "parts");
  assert.deepEqual(parts.sampleTypes, ["null", "boolean", "object"]);
  const pixels = field(parts.items[2], "pixels");
  assert.equal(pixels.length, 4);
  assert.equal(pixels.binaryCandidate, true);
  assert.equal(JSON.stringify(event).includes(png), false);
  assert.doesNotMatch(JSON.stringify(event), /example|private|signature|hidden|apiKey|test-only-key|image\/jpeg|hero_curated/);
});

test("hero diagnostics bound wide arrays, nested objects and field counts", async () => {
  const event = await unknownHero({ nested: { a: { b: { c: { d: { unreachable: true } } } } },
    rows: Array(500).fill("private"), ...Object.fromEntries(Array.from({ length: 500 }, (_, i) => ["field" + i, i])) });
  assert.equal(event.fileEntries.truncated, true);
  const line = JSON.stringify(event);
  assert.match(line, /depthLimit/);
  assert.doesNotMatch(line, /unreachable|field499|private/);
  assert.ok(Buffer.byteLength(line) <= 8192);
});

test("asset probe stops before asset requests for unsafe paths or drifted HTML", async () => {
  for (const sourceUri of ["../outside.html", "https://example.invalid/x", "screens/fresh/index.html"]) {
    const mock = mockV2({ canvasNodes: [{ id: "fresh", sourceType: "SCREEN", sourceUri }],
      fileReply: (path) => ({ structuredContent: { fileEntries: [{ path, mimeType: "text/html", content: html }] } }) });
    await assert.rejects(probeGalleryAsset("fresh", "different", "hero", { env, fetch: mock.fetch }),
      (error) => error.details.reason === (sourceUri.startsWith("screens/") ? "SCREEN_CHANGED" : "UNVERIFIED_PROJECT_PATH"));
    assert.ok(mock.calls.filter((name) => name === "file_get").length <= 1);
  }
});

test("read-only file inspection separates envelopes and hides HTML, URLs, base64, and keys", async () => {
  const secretUrl = "https://example.invalid/?token=private";
  const mock = mockV2({ existing: true, fileReply: (path) => ({
    structuredContent: { files: [{ mimeType: path.endsWith(".png") ? "image/png" : "text/html",
      payload: path.endsWith(".png") ? png : html, link: secretUrl, apiKey: env.STITCH_API_KEY }] },
    content: [{ type: "text", text: JSON.stringify({ result: [{ content: html, mimeType: "text/html" }] }) }],
  }) });
  const result = await inspectStitchV2File("fresh", { env, fetch: mock.fetch });
  assert.equal(result.html.structuredContent.files.length, 1);
  assert.equal(result.html.structuredContent.files.items[0].mimeType.mime, "text/html");
  assert.equal(result.html.structuredContent.files.items[0].payload.format, "html-like");
  assert.equal(result.image.structuredContent.files.items[0].payload.format, "base64-like");
  assert.equal(result.html.parsedText[0].result.length, 1);
  for (const value of [html, png, secretUrl, env.STITCH_API_KEY]) assert.equal(JSON.stringify(result).includes(value), false);
  assert.equal(mock.calls.filter((name) => name === "file_get").length, 2);
  assert.ok(!mock.calls.includes("conversation_send_message"));
});

test("file inspection reports unadvertised images and rejects missing screens without file calls", async () => {
  const mock = mockV2({ existing: true, image: false });
  const result = await inspectStitchV2File("fresh", { env, fetch: mock.fetch });
  assert.equal(result.image.status, "not-advertised");
  assert.equal(mock.calls.filter((name) => name === "file_get").length, 1);
  await assert.rejects(inspectStitchV2File("missing", { env, fetch: mock.fetch }),
    (error) => error.details.reason === "SCREEN_ID_NOT_FOUND");
  assert.equal(mock.calls.filter((name) => name === "file_get").length, 1);
});

test("failed file parsing distinguishes directory creation from artifact saving", async (t) => {
  const mock = mockV2({ existing: true, fileReply: () => ({ structuredContent: { unexpected: [] } }) });
  const progress = [];
  await assert.rejects(fetchStitchV2Screen("fresh", {
    env, fetch: mock.fetch, outputDirectory: await fixtureDirectory(t), onProgress: (event) => progress.push(event),
  }), (error) => error.details.reason === "V2_FILES_SHAPE_UNKNOWN" && error.details.stage === "html-fetch");
  assert.ok(progress.some((event) => event.stage === "directory-create" && event.status === "completed"));
  assert.ok(!progress.some((event) => event.stage === "file-save"));
});

test("V2 fileEntries saves the matching UTF-8 HTML once and records the unavailable image", async (t) => {
  const actualHtml = "<!doctype html><html><body>作品一覧</body></html>";
  const secretUrl = "https://example.invalid/?token=private";
  const entry = { path: "screens/fresh/index.html", content: actualHtml, contentSizeBytes: String(Buffer.byteLength(actualHtml)),
    etag: "etag-value", mimeType: "text/html", resourceUri: secretUrl };
  const mock = mockV2({ existing: true, image: false, fileReply: () => ({
    structuredContent: { fileEntries: [entry] },
    content: [{ type: "text", text: JSON.stringify({ fileEntries: [{ ...entry, content: "<html>wrong</html>" }] }) }],
  }) });
  const result = await fetchStitchV2Screen("fresh", { env, fetch: mock.fetch, outputDirectory: await fixtureDirectory(t) });
  assert.equal(await readFile(result.htmlPath, "utf8"), actualHtml);
  const metadataText = await readFile(result.metadataPath, "utf8");
  const metadata = JSON.parse(metadataText);
  assert.equal(metadata.status, "partial");
  assert.deepEqual(metadata.missing, ["image"]);
  assert.equal(metadata.imageFailure.reason, "IMAGE_NOT_ADVERTISED");
  assert.equal(result.imageFailure.reason, "IMAGE_NOT_ADVERTISED");
  assert.ok(!metadataText.includes(secretUrl));
  assert.ok(!metadataText.includes(env.STITCH_API_KEY));
  assert.equal(mock.calls.filter((name) => name === "file_get").length, 1);
  assert.ok(!mock.calls.includes("conversation_send_message"));
});

test("V2 fileEntries rejects missing, multiple, mismatched, or invalid HTML files", async (t) => {
  const good = { path: "screens/fresh/index.html", content: html, mimeType: "text/html" };
  const cases = [
    [[], "UNEXPECTED_FILE_COUNT"],
    [[good, good], "UNEXPECTED_FILE_COUNT"],
    [[{ ...good, path: "other.html" }], "FILE_PATH_MISMATCH"],
    [[{ ...good, mimeType: "image/png" }], "FILE_MIME_MISMATCH"],
    [[{ ...good, content: undefined }], "MISSING_FILE_CONTENT"],
    [[{ ...good, contentSizeBytes: "1" }], "HTML_SIZE_MISMATCH"],
    [[{ ...good, content: "plain text" }], "INVALID_HTML_CONTENT"],
  ];
  for (const [entries, reason] of cases) {
    const mock = mockV2({ existing: true, image: false, fileReply: () => ({ structuredContent: { fileEntries: entries } }) });
    await assert.rejects(fetchStitchV2Screen("fresh", {
      env, fetch: mock.fetch, outputDirectory: await fixtureDirectory(t),
    }), (error) => error.details.reason === reason && error.details.stage === "html-fetch");
    assert.ok(!mock.calls.includes("conversation_send_message"));
  }
});

test("V2 fileEntries can read JSON text when structuredContent is absent", async (t) => {
  const mock = mockV2({ existing: true, image: false, fileReply: () => ({ content: [{
    type: "text", text: JSON.stringify({ fileEntries: [{ path: "screens/fresh/index.html", content: html, mimeType: "text/html" }] }),
  }] }) });
  const result = await fetchStitchV2Screen("fresh", { env, fetch: mock.fetch, outputDirectory: await fixtureDirectory(t) });
  assert.equal(await readFile(result.htmlPath, "utf8"), html);
  assert.equal(mock.calls.filter((name) => name === "file_get").length, 1);
  assert.ok(!mock.calls.includes("conversation_send_message"));
});

test("V2 canvasNodes use resource names to distinguish screens sharing one canvas", async (t) => {
  const first = { canvasId: "shared", name: "projects/123/canvases/shared/nodes/first", sourceType: "SCREEN",
    sourceUri: "screens/fresh/index.html", createTime: "2026-01-01", etag: "v1", height: 100, width: 100,
    title: "First", updateTime: "2026-01-01", x: 0, y: 0 };
  const second = { ...first, name: "projects/123/canvases/shared/nodes/second", sourceUri: "screens/second/index.html", deviceType: "DESKTOP" };
  const mock = mockV2({ canvasNodes: [first, second] });
  const options = { env, fetch: mock.fetch, outputDirectory: await fixtureDirectory(t) };
  const screens = await listStitchV2Screens(options);
  assert.equal(screens.length, 2);
  assert.equal(screens[0].title, "First");
  assert.notEqual(screens[0].id, screens[1].id);
  assert.ok(screens.every((item) => /^node-[a-f0-9]{64}$/.test(item.id)));
  const result = await fetchStitchV2Screen(screens[0].id, options);
  assert.equal(await readFile(result.htmlPath, "utf8"), html);
  assert.deepEqual(result.missing, ["image"]);
  assert.ok(!mock.calls.includes("conversation_send_message"));
});

test("V2 safely reports empty, unknown, and URL canvas nodes without exposing URI values", async (t) => {
  const empty = mockV2({ canvasNodes: [] });
  assert.deepEqual(await listStitchV2Screens({ env, fetch: empty.fetch }), []);
  const secretUri = "https://example.invalid/file?token=secret";
  const mock = mockV2({ canvasNodes: [
    { canvasId: "shared", name: "node-a", sourceType: "SCREEN", sourceUri: secretUri, title: secretUri },
    { canvasId: "shared", name: "node-b", sourceType: "UNRECOGNIZED", sourceUri: "relative/file" },
  ] });
  const options = { env, fetch: mock.fetch, outputDirectory: await fixtureDirectory(t) };
  const inspection = await inspectStitchV2Canvas(options);
  assert.deepEqual(inspection.canvasSummary.map((node) => node.sourceUriKind), ["http-url", "relative-path"]);
  assert.equal(JSON.stringify(inspection).includes(secretUri), false);
  const screens = await listStitchV2Screens(options);
  assert.equal(screens.length, 1);
  assert.equal(screens[0].sourceUriKind, "unsupported-or-missing");
  assert.equal(screens[0].title, undefined);
  assert.equal(JSON.stringify(screens).includes(secretUri), false);
  await assert.rejects(fetchStitchV2Screen(screens[0].id, options), (error) => error.details.reason === "UNSUPPORTED_SOURCE_URI");
  assert.ok(!mock.calls.includes("file_get"));
  assert.ok(!mock.calls.includes("conversation_send_message"));
});

test("read-only V2 inspection and explicit screen fetch never generate", async (t) => {
  const mock = mockV2({ existing: true });
  const options = { env, fetch: mock.fetch, outputDirectory: await fixtureDirectory(t) };
  const shape = await inspectStitchV2Canvas(options);
  assert.equal(shape.shape.nodes.type, "array");
  assert.equal(JSON.stringify(shape).includes("screens/fresh"), false);
  const screens = await listStitchV2Screens(options);
  assert.deepEqual(screens.map((screen) => screen.id), ["old", "fresh"]);
  const result = await fetchStitchV2Screen("fresh", options);
  assert.equal(await readFile(result.htmlPath, "utf8"), html);
  assert.deepEqual(await readFile(result.imagePath), Buffer.from(png, "base64"));
  assert.ok(!mock.calls.includes("conversation_send_message"));
});

test("explicit screen fetch rejects absent and unsafe IDs without generating", async (t) => {
  const mock = mockV2({ existing: true });
  const options = { env, fetch: mock.fetch, outputDirectory: await fixtureDirectory(t) };
  await assert.rejects(fetchStitchV2Screen("../fresh", options), (error) => error.code === "CONFIG");
  await assert.rejects(fetchStitchV2Screen("missing", options), (error) => error.details.reason === "SCREEN_ID_NOT_FOUND");
  assert.ok(!mock.calls.includes("file_get"));
  assert.ok(!mock.calls.includes("conversation_send_message"));
});

test("V2 selects a newly added screen and saves HTML, PNG and metadata", async (t) => {
  const mock = mockV2();
  const result = await generateV2(prompt, { env, fetch: mock.fetch, outputDirectory: await fixtureDirectory(t) });
  assert.equal(result.screenName, "fresh");
  assert.equal(await readFile(result.htmlPath, "utf8"), html);
  assert.deepEqual(await readFile(result.imagePath), Buffer.from(png, "base64"));
  assert.equal(JSON.parse(await readFile(result.metadataPath, "utf8")).status, "complete");
  assert.equal(mock.calls.filter((tool) => tool === "conversation_send_message").length, 1);
});

test("V2 resumes an asynchronous result without sending the prompt again or using an existing screen", async (t) => {
  const mock = mockV2({ image: false, wait: true, timeout: true });
  const options = { env, fetch: mock.fetch, outputDirectory: await fixtureDirectory(t) };
  let run;
  await assert.rejects(generateV2(prompt, options), (error) => {
    run = error.details.run;
    return error.code === "PENDING" && !!run;
  });
  assert.ok(!mock.calls.includes("file_get"));
  mock.ready();
  const result = await resumeStitchV2(run, options);
  assert.deepEqual(result.missing, ["image"]);
  assert.equal(await readFile(result.htmlPath, "utf8"), html);
  assert.equal(JSON.parse(await readFile(result.metadataPath, "utf8")).status, "partial");
  const originalMetadata = await readFile(result.metadataPath, "utf8");
  await assert.rejects(resumeStitchV2(run, options), (error) => error.code === "SAVE" && error.details.stage === "file-save");
  assert.equal(await readFile(result.htmlPath, "utf8"), html);
  assert.equal(await readFile(result.metadataPath, "utf8"), originalMetadata);
  assert.equal(mock.calls.filter((tool) => tool === "conversation_send_message").length, 1);
});

test("V2 preserves HTML and reports the image retrieval failure", async (t) => {
  const mock = mockV2({ imageError: true });
  const result = await generateV2(prompt, { env, fetch: mock.fetch, outputDirectory: await fixtureDirectory(t) });
  assert.equal(await readFile(result.htmlPath, "utf8"), html);
  assert.deepEqual(result.missing, ["image"]);
  assert.equal(result.imageFailure.httpStatus, 503);
});

test("V2 shows every advertised required field and refuses to generate with an unsupported field", async () => {
  const mock = mockV2({ extraRequired: true });
  const options = { env, fetch: mock.fetch };
  const schemas = await inspectStitchV2Schemas(options);
  assert.ok(schemas.find((tool) => tool.name === "conversation_send_message").inputSchema.required.includes("threadId"));
  await assert.rejects(generateV2(prompt, options), (error) => error.details.reason === "V2_INPUT_SCHEMA_MISMATCH");
  assert.ok(!mock.calls.includes("conversation_send_message"));
});

test("V2 refuses to guess which screen was generated when multiple new screens are visible", async (t) => {
  const mock = mockV2({ multiple: true });
  await assert.rejects(generateV2(prompt, { env, fetch: mock.fetch, outputDirectory: await fixtureDirectory(t) }),
    (error) => error.details.reason === "AMBIGUOUS_NEW_SCREENS");
  assert.ok(!mock.calls.includes("file_get"));
});

function mockStitch(override = async () => undefined, { session = true } = {}) {
  const requests = [];
  const closedSessions = [];
  return {
    requests,
    closedSessions,
    fetch: async (url, init) => {
      assert.equal(url, "https://stitch.googleapis.com/mcp");
      assert.equal(init.redirect, "error");
      assert.equal(init.headers.get("x-goog-api-key"), env.STITCH_API_KEY);
      if (init.method === "DELETE") {
        assert.equal(init.headers.get("mcp-protocol-version"), "2025-06-18");
        assert.equal(init.body, undefined);
        closedSessions.push(init.headers.get("mcp-session-id"));
        return new Response(null, { status: 405 });
      }
      assert.equal(init.method, "POST");
      assert.equal(init.headers.get("accept"), "application/json, text/event-stream");
      assert.equal(init.body.includes(env.STITCH_API_KEY), false);
      const message = JSON.parse(init.body);
      requests.push(message);
      const reply = (result) => ({ jsonrpc: "2.0", id: message.id, result });
      if (message.method === "initialize") {
        assert.equal(init.headers.has("mcp-session-id"), false);
        assert.equal(message.params.protocolVersion, "2025-06-18");
        return Response.json(reply({ protocolVersion: "2025-06-18", capabilities: { tools: {} } }), {
          headers: session ? { "mcp-session-id": "mock-session" } : {},
        });
      }
      assert.equal(init.headers.get("mcp-session-id"), session ? "mock-session" : null);
      assert.equal(init.headers.get("mcp-protocol-version"), "2025-06-18");
      if (Object.hasOwn(message, "result")) {
        assert.deepEqual(message.result, {});
        return new Response(null, { status: 202 });
      }

      const overridden = await override(message, init.signal);
      if (overridden) return overridden;
      if (message.method === "notifications/initialized") {
        assert.equal(Object.hasOwn(message, "id"), false);
        return new Response(null, { status: 202 });
      }
      const { name, arguments: args } = message.params;
      if (name === "get_project") {
        assert.deepEqual(args, { name: "projects/123" });
        return Response.json(reply({ structuredContent: { name: "projects/123", projectType: "DESIGN_V2", title: "Private project" } }));
      }
      if (name === "generate_screen_from_text") {
        assert.deepEqual(args, { projectId: "123", prompt, deviceType: "DESKTOP" });
        const data = reply({ structuredContent: {
          outputComponents: [{ designSystem: {} }, { design: { screens: [{ name: screenName }] } }],
        } });
        const otherMessage = { jsonrpc: "2.0", id: message.id, method: "ping" };
        const stream = `event: message\r\ndata: ${JSON.stringify(otherMessage)}\r\n\r\nevent: message\r\ndata: ${JSON.stringify(data)}\r\n\r\n`;
        return new Response(stream, { headers: { "content-type": "text/event-stream" } });
      }
      if (name === "get_screen") {
        assert.deepEqual(args, { name: screenName });
        return Response.json(reply({ structuredContent: {
          htmlCode: { name: "projects/123/files/html", downloadUrl: "https://example.invalid/html" },
          screenshot: { name: "projects/123/files/png" },
        } }));
      }
      assert.equal(name, "download_file");
      assert.match(args.name, /^projects\/123\/files\/(html|png)$/);
      const file = args.name.endsWith("/html") ? { html } : { image: png };
      return Response.json(reply({ content: [{ type: "text", text: JSON.stringify(file) }] }));
    },
  };
}

async function fixtureDirectory(t) {
  const root = fileURLToPath(new URL("../artifacts/", import.meta.url));
  await mkdir(root, { recursive: true });
  const directory = await mkdtemp(join(root, "stitch-test-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

async function sdkFixture(t, entry, format = "import") {
  const root = await fixtureDirectory(t);
  const directory = join(root, "SDK fixture # 日本語");
  const packageDirectory = join(directory, "node_modules", "@google", "stitch-sdk");
  await mkdir(packageDirectory, { recursive: true });
  await writeFile(join(packageDirectory, "package.json"), JSON.stringify({
    type: "module",
    exports: { ".": { [format]: "./index.js" } },
  }));
  await writeFile(join(packageDirectory, "index.js"), entry);
  return new URL("./", pathToFileURL(join(directory, "package.json")));
}

test("loads an import-only SDK from a probe directory with spaces and non-ASCII characters", async (t) => {
  const directory = await sdkFixture(t, `
    export class StitchToolClient {
      listTools() {}
      callTool() {}
      close() {}
    }
  `);
  const Client = await loadStitchSdk(directory);
  assert.equal(Client.name, "StitchToolClient");
});

test("distinguishes a missing SDK entry from a failing ESM import", async (t) => {
  const wrongCondition = await sdkFixture(t, "", "require");
  await assert.rejects(loadStitchSdk(wrongCondition), {
    stage: "sdk-resolve", message: "SDK_ENTRY_RESOLUTION_FAILED", nodeCode: "ERR_PACKAGE_PATH_NOT_EXPORTED",
  });
  const brokenImport = await sdkFixture(t, 'import "./missing-dependency.js";');
  await assert.rejects(loadStitchSdk(brokenImport), {
    stage: "sdk-import", message: "SDK_ENTRY_IMPORT_FAILED", nodeCode: "ERR_MODULE_NOT_FOUND",
  });
});

test("rejects an SDK that lacks the required client methods", async (t) => {
  const directory = await sdkFixture(t, "export class StitchToolClient {}");
  await assert.rejects(loadStitchSdk(directory), {
    stage: "sdk-exports", message: "SDK_CLIENT_EXPORT_INCOMPATIBLE",
  });
});

test("generates once and saves the HTML and PNG returned by MCP", async (t) => {
  const mock = mockStitch();
  const progress = [];
  const outputDirectory = await fixtureDirectory(t);
  const result = await generateStitchDesign(prompt, { env, fetch: mock.fetch, outputDirectory, onProgress: (event) => progress.push(event) });
  assert.equal(result.screenName, screenName);
  assert.equal(await readFile(result.htmlPath, "utf8"), html);
  assert.equal((await readFile(result.imagePath)).toString("base64"), png);
  assert.deepEqual(
    mock.requests.filter((request) => request.method === "tools/call").map((request) => request.params.name),
    ["generate_screen_from_text", "get_screen", "download_file", "download_file"],
  );
  const generation = mock.requests.find((request) => request.params?.name === "generate_screen_from_text");
  assert.ok(mock.requests.some((request) => request.id === generation.id && Object.hasOwn(request, "result")));
  assert.deepEqual(mock.closedSessions, ["mock-session"]);
  assert.deepEqual(progress.filter((event) => event.status === "completed").map((event) => event.stage), [
    "mcp-initialize", "design-generate", "result-parse", "screen-fetch", "html-fetch", "image-fetch", "file-save",
  ]);
});

test("checks project read access without generating or downloading a screen", async () => {
  const mock = mockStitch(undefined, { session: false });
  assert.deepEqual(await checkStitchProject({ env, fetch: mock.fetch }), { projectType: "DESIGN_V2" });
  assert.deepEqual(mock.requests.map((request) => request.method), [
    "initialize", "notifications/initialized", "tools/call",
  ]);
  assert.equal(mock.requests.at(-1).params.name, "get_project");
  assert.deepEqual(mock.closedSessions, []);
});

function projectReply(id) {
  return JSON.stringify({ jsonrpc: "2.0", id, result: { structuredContent: {
    name: "projects/123", projectType: "DESIGN_V2", title: "非公開の作品",
  } } });
}

test("rejects attempts to raise or disable byte ceilings before sending a request", async () => {
  const mock = mockStitch();
  for (const limits of [{ bodyLimitBytes: 30 * 1024 * 1024 + 1 }, { sessionLimitBytes: 160 * 1024 * 1024 + 1 },
    { bodyLimitBytes: NaN }, { sessionLimitBytes: 0 }]) {
    await assert.rejects(checkStitchProject({ env, fetch: mock.fetch, ...limits }), { code: "CONFIG" });
  }
  assert.equal(mock.requests.length, 0);
});

test("shares the budget across JSON initialization and SSE but not across sessions", async () => {
  const init = JSON.stringify({ jsonrpc: "2.0", id: 1, result: {
    protocolVersion: "2025-06-18", capabilities: { tools: {} },
  } });
  const event = `data: ${projectReply(2)}\n\n`;
  const options = { env, sessionLimitBytes: Buffer.byteLength(init) + Buffer.byteLength(event),
    fetch: async (_, request) => {
      const { method } = JSON.parse(request.body);
      if (method === "initialize") return new Response(init, { headers: { "content-type": "application/json" } });
      if (method === "notifications/initialized") return new Response(null, { status: 202 });
      return new Response(event, { headers: { "content-type": "text/event-stream" } });
    } };
  await assert.rejects(checkStitchProject({ ...options, sessionLimitBytes: options.sessionLimitBytes - 1 }),
    error => error.details.reason === "TOTAL_BODY_LIMIT" && error.details.stage === "project-fetch");
  for (let i = 0; i < 2; i++) assert.deepEqual(await checkStitchProject(options), { projectType: "DESIGN_V2" });
});

test("counts JSON bytes before parsing, independent of missing, malformed or misleading Content-Length", async () => {
  for (const [bytes, length] of [[511], [512, "invalid"], [513], [513, "1"], [513, "invalid"]]) {
    const mock = mockStitch(({ method, id }) => {
      if (method !== "tools/call") return;
      const body = Buffer.alloc(bytes, 32);
      body.write(projectReply(id));
      return new Response(body, { headers: { "content-type": "application/json", ...(length && { "content-length": length }) } });
    });
    const result = checkStitchProject({ env, fetch: mock.fetch, bodyLimitBytes: 512 });
    if (bytes <= 512) assert.deepEqual(await result, { projectType: "DESIGN_V2" });
    else await assert.rejects(result, error => error.code === "RESPONSE" && error.details.reason === "BODY_LIMIT");
    assert.deepEqual(mock.closedSessions, ["mock-session"]);
  }
});

test("accepts split SSE delimiters and UTF-8 at the byte limit and counts earlier events", async () => {
  const event = id => `: keepalive\r\n\r\ndata: ${projectReply(id)}\r\n\r\n`;
  for (const extra of [0, 1]) {
    const mock = mockStitch(({ method, id }) => {
      if (method !== "tools/call") return;
      const body = Buffer.from(event(id));
      let offset = 0;
      return new Response(new ReadableStream({
        pull(controller) {
          if (offset === body.length) return controller.close();
          controller.enqueue(body.subarray(offset, ++offset));
        },
      }), { headers: { "content-type": "text/event-stream" } });
    });
    const result = checkStitchProject({ env, fetch: mock.fetch, bodyLimitBytes: Buffer.byteLength(event(2)) - extra });
    if (extra) await assert.rejects(result, error => error.code === "RESPONSE" && error.details.reason === "BODY_LIMIT");
    else assert.deepEqual(await result, { projectType: "DESIGN_V2" });
  }
});

test("cancels an oversized unterminated SSE event without logging or resending generation", async () => {
  let cancelled = 0, pulls = 0;
  const progress = [];
  const mock = mockStitch(({ params }) => {
    if (params?.name !== "generate_screen_from_text") return;
    return new Response(new ReadableStream({
      pull(controller) {
        if (++pulls > 20) return controller.close();
        controller.enqueue(Buffer.from("data: private-response".repeat(4)));
      },
      cancel() { cancelled++; },
    }), { headers: { "content-type": "text/event-stream" } });
  });
  await assert.rejects(generateStitchDesign(prompt, { env, fetch: mock.fetch, bodyLimitBytes: 512,
    onProgress: event => progress.push(event) }), error => {
    assert.equal(error.details.reason, "BODY_LIMIT");
    assert.equal(error.details.stage, "design-generate");
    assert.doesNotMatch(JSON.stringify([error, error.message, progress]), /private-response|test-only-key/);
    return true;
  });
  assert.equal(cancelled, 1);
  assert.ok(pulls < 20);
  assert.equal(mock.requests.filter(r => r.params?.name === "generate_screen_from_text").length, 1);
});

test("times out and cancels when an SSE event never ends below the byte limit", async () => {
  let cancelled = false;
  const mock = mockStitch(({ method }) => {
    if (method !== "tools/call") return;
    return new Response(new ReadableStream({
      start(controller) { controller.enqueue(Buffer.from("data: unfinished")); },
      cancel() { cancelled = true; },
    }), { headers: { "content-type": "text/event-stream" } });
  });
  // AbortSignal.timeout alone does not keep the Node test process alive.
  const guard = globalThis.setTimeout(() => {}, 2000);
  try {
    await assert.rejects(checkStitchProject({ env, fetch: mock.fetch, timeoutMs: 50 }), { code: "TIMEOUT" });
    assert.equal(cancelled, true);
  } finally { clearTimeout(guard); }
});

test("inspects paginated tool schemas without calling any tool or exposing server text", async () => {
  const mock = mockStitch((message) => {
    if (message.method === "notifications/initialized") return;
    assert.equal(message.method, "tools/list");
    const first = message.params === undefined;
    if (!first) assert.equal(message.params.cursor, "private-page-token");
    return Response.json({
      jsonrpc: "2.0", id: message.id,
      result: first ? {
        tools: [{
          name: "get_project", inputSchema: { type: "object", properties: { name: { type: "string" } }, required: ["name"] },
          description: env.STITCH_API_KEY,
        }],
        nextCursor: "private-page-token",
      } : {
        tools: [{
          name: "generate_screen_from_text",
          inputSchema: {
            type: "object", required: ["projectId", "prompt", env.STITCH_API_KEY],
            properties: {
              projectId: { type: "string", default: env.STITCH_API_KEY },
              prompt: { type: "string" },
              deviceType: { type: "string", enum: ["DESKTOP", env.STITCH_API_KEY] },
            },
          },
        }, { name: env.STITCH_API_KEY }],
      },
    });
  });
  // The mock handles MCP initialization and the initialized notification separately.
  const result = await inspectStitchTools({ env, fetch: mock.fetch });
  const generation = result.find((tool) => tool.name === "generate_screen_from_text");
  assert.deepEqual(generation.inputSchema, {
    type: "object", otherRequiredCount: 1,
    properties: [
      { name: "projectId", type: "string", required: true },
      { name: "prompt", type: "string", required: true },
      { name: "deviceType", type: "string", required: false, enum: ["DESKTOP"] },
    ],
  });
  assert.equal(result.find((tool) => tool.name === "download_file").available, false);
  assert.equal(generation.requestComparison.status, "mismatch");
  assert.equal(generation.requestComparison.requiredNotSent, 1);
  assert.equal(JSON.stringify(result).includes(env.STITCH_API_KEY), false);
  assert.equal(JSON.stringify(result).includes("private-page-token"), false);
  assert.equal(mock.requests.filter((message) => message.method === "tools/list").length, 2);
  assert.equal(mock.requests.some((message) => message.method === "tools/call"), false);
});

test("compares advertised argument types and device values with the generation request", () => {
  const properties = { projectId: { type: "string" }, prompt: { type: "string" }, deviceType: { type: "string" } };
  const compare = (schema) => describeStitchTools([{
    name: "generate_screen_from_text",
    inputSchema: { type: "object", required: ["projectId", "prompt"], properties, ...schema },
  }]).find((tool) => tool.name === "generate_screen_from_text").requestComparison;
  assert.equal(compare({}).status, "basic-match");
  assert.equal(compare({ properties: { ...properties, deviceType: { type: "string", enum: ["MOBILE"] } } }).deviceRejected, true);
  assert.equal(compare({ properties: { ...properties, projectId: { type: "integer" } } }).status, "mismatch");
  assert.equal(compare({ allOf: [] }).status, "indeterminate");
});

test("extracts a safe service status and a compatibility reason from both tool error channels", async () => {
  const mock = mockStitch((message) => message.params?.name === "generate_screen_from_text" ? Response.json({
    jsonrpc: "2.0", id: message.id,
    result: {
      isError: true,
      structuredContent: { error: { code: 400, status: "FAILED_PRECONDITION", message: env.STITCH_API_KEY } },
      content: [{ type: "text", text: JSON.stringify({
        error: { message: "This tool requires a DESIGN_V2 project. Internal context: private server text" },
      }) }],
    },
  }) : undefined);
  await assert.rejects(generateStitchDesign(prompt, { env, fetch: mock.fetch }), (error) => {
    assert.equal(error.details.kind, "mcp-tool");
    assert.equal(error.details.httpStatus, 200);
    assert.equal(error.details.serviceCode, 400);
    assert.equal(error.details.serviceStatus, "FAILED_PRECONDITION");
    assert.equal(error.details.reason, "PROJECT_TYPE_INCOMPATIBLE");
    const output = JSON.stringify({ ...error.details, message: error.message });
    assert.ok(!output.includes(env.STITCH_API_KEY));
    assert.ok(!output.includes("private server text"));
    return true;
  });
});

test("omits arbitrary upstream statuses and messages from unknown tool errors", async () => {
  const mock = mockStitch((message) => message.params?.name === "generate_screen_from_text" ? Response.json({
    jsonrpc: "2.0", id: message.id,
    result: { isError: true, content: [{ type: "text", text: JSON.stringify({
      error: { status: "PRIVATE_UNKNOWN_STATUS", message: "private backend context" },
    }) }] },
  }) : undefined);
  await assert.rejects(generateStitchDesign(prompt, { env, fetch: mock.fetch }), (error) => {
    assert.equal(error.details.reason, "UNCLASSIFIED_REMOTE_ERROR");
    assert.equal(error.details.serviceStatus, undefined);
    assert.ok(!JSON.stringify({ ...error.details, message: error.message }).includes("private"));
    return true;
  });
});

test("stops if the server does not acknowledge initialization with HTTP 202", async () => {
  const mock = mockStitch((message) => {
    if (message.method === "notifications/initialized") return Response.json({});
  });
  await assert.rejects(generateStitchDesign(prompt, { env, fetch: mock.fetch }), { code: "RESPONSE" });
  assert.equal(mock.requests.length, 2);
  assert.deepEqual(mock.closedSessions, ["mock-session"]);
});

test("reports an expired session without automatically generating again", async () => {
  const mock = mockStitch((message) => message.method === "tools/call" ? new Response(null, { status: 404 }) : undefined);
  await assert.rejects(generateStitchDesign(prompt, { env, fetch: mock.fetch }), { code: "SESSION" });
  assert.deepEqual(mock.requests.map((request) => request.method), [
    "initialize", "notifications/initialized", "tools/call",
  ]);
  assert.deepEqual(mock.closedSessions, []);
});

test("rejects an external URL supplied as a file resource name", async () => {
  const mock = mockStitch((message) => {
    if (message.params?.name !== "get_screen") return;
    return Response.json({
      jsonrpc: "2.0", id: message.id,
      result: { structuredContent: { htmlCode: { name: "https://example.invalid/html" } } },
    });
  });
  await assert.rejects(generateStitchDesign(prompt, { env, fetch: mock.fetch }), { code: "RESPONSE" });
  assert.deepEqual(
    mock.requests.filter((request) => request.method === "tools/call").map((request) => request.params.name),
    ["generate_screen_from_text", "get_screen"],
  );
});

test("saves only the asset that Stitch provides", async (t) => {
  const mock = mockStitch((message) => {
    if (message.params?.name === "get_screen") {
      return Response.json({
        jsonrpc: "2.0", id: message.id,
        result: { structuredContent: { htmlCode: { name: "projects/123/files/html" } } },
      });
    }
  });
  const outputDirectory = await fixtureDirectory(t);
  const result = await generateStitchDesign(prompt, { env, fetch: mock.fetch, outputDirectory });
  assert.equal(await readFile(result.htmlPath, "utf8"), html);
  assert.equal(result.imagePath, undefined);
});

test("requires an API key before opening an MCP connection", async () => {
  await assert.rejects(generateStitchDesign(prompt, {
    env: {}, fetch: async () => assert.fail("Unexpected network call"),
  }), { code: "AUTH" });
});

test("reports authentication failure without exposing the response body", async () => {
  await assert.rejects(generateStitchDesign(prompt, {
    env, fetch: async () => new Response(env.STITCH_API_KEY, { status: 401 }),
  }), (error) => error.code === "AUTH" && !error.message.includes(env.STITCH_API_KEY));
});

test("aborts a timed-out request", async () => {
  const fetch = async (_url, { signal }) => {
    await setTimeout(1_000, undefined, { signal });
    assert.fail("Request was not aborted");
  };
  await assert.rejects(generateStitchDesign(prompt, { env, fetch, timeoutMs: 20 }), { code: "TIMEOUT" });
});

test("reports HTTP quota exhaustion", async () => {
  await assert.rejects(generateStitchDesign(prompt, {
    env, fetch: async () => new Response(null, { status: 429 }),
  }), (error) => error.code === "QUOTA" && error.details.kind === "http"
    && error.details.httpStatus === 429 && error.details.stage === "mcp-initialize");
});

test("reports a tool quota error without retrying generation", async () => {
  const mock = mockStitch((message) => message.method === "tools/call" ? Response.json({
    jsonrpc: "2.0", id: message.id,
    result: { isError: true, content: [{ type: "text", text: "RESOURCE_EXHAUSTED" }] },
  }) : undefined);
  await assert.rejects(generateStitchDesign(prompt, { env, fetch: mock.fetch }),
    (error) => error.code === "QUOTA" && error.details.kind === "mcp-tool" && error.details.httpStatus === 200
      && error.details.stage === "design-generate" && error.details.tool === "generate_screen_from_text");
  assert.equal(mock.requests.filter((request) => request.method === "tools/call").length, 1);
});

test("rejects a response without a generated screen", async () => {
  const mock = mockStitch((message) => message.method === "tools/call" ? Response.json({
    jsonrpc: "2.0", id: message.id, result: { structuredContent: { outputComponents: [] } },
  }) : undefined);
  await assert.rejects(generateStitchDesign(prompt, { env, fetch: mock.fetch }),
    (error) => error.code === "RESPONSE" && error.details.stage === "result-parse");
});

test("preserves a JSON-RPC code without exposing the server message or data", async () => {
  const mock = mockStitch((message) => message.method === "tools/call" ? Response.json({
    jsonrpc: "2.0", id: message.id,
    error: { code: -32602, message: `Invalid params: ${env.STITCH_API_KEY}`, data: { token: env.STITCH_API_KEY } },
  }) : undefined);
  await assert.rejects(generateStitchDesign(prompt, { env, fetch: mock.fetch }), (error) => {
    const { kind, rpcCode, reason, tool, stage } = error.details;
    assert.deepEqual({ kind, rpcCode, reason, tool, stage }, {
      kind: "json-rpc", rpcCode: -32602, reason: "INVALID_ARGUMENT",
      tool: "generate_screen_from_text", stage: "design-generate",
    });
    assert.equal(JSON.stringify({ message: error.message, ...error.details }).includes(env.STITCH_API_KEY), false);
    return true;
  });
});

test("distinguishes an HTTP timeout during HTML retrieval from a local timeout", async () => {
  const mock = mockStitch((message) => message.params?.arguments?.name === "projects/123/files/html"
    ? new Response(null, { status: 504 }) : undefined);
  await assert.rejects(generateStitchDesign(prompt, { env, fetch: mock.fetch }),
    (error) => error.code === "TIMEOUT" && error.details.kind === "http"
      && error.details.httpStatus === 504 && error.details.stage === "html-fetch");
});

test("reports a client-side generation timeout and does not repeat generation", async () => {
  const mock = mockStitch(async (message, signal) => {
    if (message.params?.name !== "generate_screen_from_text") return;
    await setTimeout(1_000, undefined, { signal });
    assert.fail("Generation was not aborted");
  });
  await assert.rejects(generateStitchDesign(prompt, { env, fetch: mock.fetch, timeoutMs: 20 }),
    (error) => error.code === "TIMEOUT" && error.details.kind === "timeout"
      && error.details.timeoutMs === 20 && error.details.stage === "design-generate");
  assert.equal(mock.requests.filter((message) => message.params?.name === "generate_screen_from_text").length, 1);
});

test("identifies an invalid image separately from the completed HTML download", async () => {
  const mock = mockStitch((message) => message.params?.arguments?.name === "projects/123/files/png" ? Response.json({
    jsonrpc: "2.0", id: message.id, result: { structuredContent: { image: "not a PNG" } },
  }) : undefined);
  const progress = [];
  await assert.rejects(generateStitchDesign(prompt, { env, fetch: mock.fetch, onProgress: (event) => progress.push(event) }),
    (error) => error.code === "RESPONSE" && error.details.stage === "image-fetch");
  assert.ok(progress.some((event) => event.stage === "html-fetch" && event.status === "completed"));
  assert.ok(!progress.some((event) => event.stage === "file-save"));
});

test("reports artifact save failures", async (t) => {
  const mock = mockStitch();
  const outputDirectory = join(await fixtureDirectory(t), "occupied");
  await writeFile(outputDirectory, "keep");
  await assert.rejects(generateStitchDesign(prompt, { env, fetch: mock.fetch, outputDirectory }),
    (error) => error.code === "SAVE" && error.details.kind === "filesystem" && error.details.stage === "file-save");
  assert.equal(await readFile(outputDirectory, "utf8"), "keep");
});
