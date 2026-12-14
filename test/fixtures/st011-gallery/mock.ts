import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

export const digest = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");

// The read-only subset of the CLI test's fetchMock, shared with the interactive rehearsal.
export function galleryMock(image?: { name: string; bytes: Buffer; width: number; height: number; alt: string }) {
  const projectId = "3011";
  const screenId = image ? "local-mock-st011-jpeg" : "local-mock-st011";
  const sourceUri = "screens/" + screenId + "/index.html";
  const jpegPath = image ? "screens/" + screenId + "/" + image.name : undefined;
  const jpeg = image?.bytes;
  let content = readFileSync(new URL("screen.html", import.meta.url), "utf8");
  if (image) {
    const tag = `<img src="${image.name}" width="${image.width}" height="${image.height}" alt="${image.alt}">`;
    content = content.replace("</style>", "li:first-child::before { display:none } li img { width:100%; height:auto; display:block }\n</style>")
      .replace("<li><b>Quiet Shapes", `<li>${tag}<b>Quiet Shapes`);
    assert(content.includes(tag));
  }
  const calls: string[] = [];
  const files: string[] = [];
  const tool = (name: string, required: string[]) => ({ name, inputSchema: { type: "object", required,
    properties: Object.fromEntries(required.map(k => [k, { type: k === "paths" ? "array" : "string" }])) } });
  const fetchMock: typeof fetch = async (url, init) => {
    assert.equal(url, "https://stitch.googleapis.com/mcp/v2");
    assert.equal(init?.method, "POST");
    const { method, id, params } = JSON.parse(String(init?.body));
    const reply = (result: object) => Response.json({ jsonrpc: "2.0", id, result });
    if (method === "initialize") return reply({ protocolVersion: "2025-06-18", capabilities: { tools: {} } });
    if (method === "notifications/initialized") return new Response(null, { status: 202 });
    if (method === "tools/list") return reply({ tools: [
      tool("project_list", []), tool("canvas_list", ["projectId"]), tool("file_get", ["projectId", "paths"]),
    ] });
    assert.equal(method, "tools/call");
    calls.push(params.name);
    if (params.name === "project_list") return reply({ structuredContent: { projects: [{ projectId }] } });
    assert.equal(params.arguments.projectId, projectId);
    if (params.name === "canvas_list") return reply({ structuredContent: {
      canvasNodes: [{ id: screenId, sourceType: "SCREEN", sourceUri }],
    } });
    assert.equal(params.name, "file_get");
    const path = params.arguments.paths[0];
    assert.deepEqual(params.arguments.paths, [path]);
    files.push(path);
    if (jpeg && path === jpegPath) return reply({ structuredContent: { fileEntries: [
      { path, mimeType: "image/jpeg", data: jpeg.toString("base64"), contentSizeBytes: String(jpeg.length) },
    ] } });
    assert.equal(path, sourceUri);
    return reply({ structuredContent: { fileEntries: [{ path: sourceUri, mimeType: "text/html", content }] } });
  };
  return { projectId, screenId, sourceUri, jpegPath, content, calls, files, fetchMock };
}

// A minimal, constant grayscale JPEG (same marker layout as the probe fixtures).
export function grayscaleJpeg() {
  const table = (id: number) => Buffer.concat([Buffer.from([255, 196, 0, 20, id, 1]), Buffer.alloc(16)]);
  return Buffer.concat([Buffer.from("ffd8ffdb004300", "hex"), Buffer.alloc(64, 1),
    Buffer.from("ffc0000b080001000201011100", "hex"), table(0), table(16), Buffer.from("ffda0008010100003f003fffd9", "hex")]);
}
