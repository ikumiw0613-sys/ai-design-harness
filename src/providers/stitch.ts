import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";

const endpoint = "https://stitch.googleapis.com/mcp";
const protocolVersion = "2025-06-18";
const artifactsDirectory = fileURLToPath(new URL("../../artifacts/", import.meta.url));
const pngSignature = Buffer.from("89504e470d0a1a0a", "hex");

const messages = {
  AUTH: "Stitch authentication or project access failed. Check STITCH_API_KEY and the project's permissions.",
  PROJECT: "Set STITCH_PROJECT_ID to the numeric ID of an existing Stitch project.",
  CONFIG: "Invalid Stitch timeout or run identifier.",
  TIMEOUT: "The Stitch request timed out. Check the project before trying again.",
  QUOTA: "The Stitch quota or rate limit was reached.",
  SESSION: "The Stitch session expired. Check the project before starting a new run.",
  RESPONSE: "Stitch returned an unexpected response or no downloadable screen.",
  REQUEST: "The Stitch request failed.",
  SAVE: "Could not save the Stitch artifacts.",
  PENDING: "No new screen is visible yet. Use --resume to read the canvas without sending another prompt.",
} as const;

type StitchStage = "mcp-initialize" | "tools-list" | "project-fetch" | "design-generate"
  | "result-parse" | "screen-fetch" | "html-fetch" | "image-fetch" | "directory-create" | "baseline-save" | "file-save";

type FailureDetails = {
  kind?: "http" | "json-rpc" | "mcp-tool" | "timeout" | "transport" | "invalid-response" | "filesystem";
  stage?: StitchStage;
  tool?: string;
  elapsedMs?: number;
  timeoutMs?: number;
  httpStatus?: number;
  rpcCode?: number;
  serviceStatus?: string;
  serviceCode?: number;
  reason?: string;
  run?: string;
};

export class StitchError extends Error {
  readonly code: keyof typeof messages;
  readonly details: Readonly<FailureDetails>;

  constructor(code: keyof typeof messages, details: FailureDetails = {}) {
    super(messages[code]);
    this.name = "StitchError";
    this.code = code;
    this.details = details;
  }
}

type StitchOptions = {
  env?: Partial<Record<"STITCH_API_KEY" | "STITCH_PROJECT_ID" | "STITCH_GENERATION_TIMEOUT_MS", string>>;
  fetch?: typeof fetch;
  timeoutMs?: number;
  outputDirectory?: string;
  onProgress?: (event: { stage: StitchStage; status: "started" | "completed" | "skipped"; elapsedMs?: number }) => void;
};

async function runStage<T>(options: StitchOptions, stage: StitchStage, work: () => T | Promise<T>) {
  const started = performance.now();
  options.onProgress?.({ stage, status: "started" });
  try {
    const value = await work();
    options.onProgress?.({
      stage, status: value === undefined && (stage === "html-fetch" || stage === "image-fetch") ? "skipped" : "completed",
      elapsedMs: Math.round(performance.now() - started),
    });
    return value;
  } catch (error) {
    if (!(error instanceof StitchError)) throw error;
    throw new StitchError(error.code, {
      kind: error.code === "RESPONSE" ? "invalid-response" : undefined,
      ...error.details, stage, elapsedMs: Math.round(performance.now() - started),
    });
  }
}

function record(value: unknown): Record<string, unknown> | undefined {
  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
}

const serviceStatuses = [
  "INVALID_ARGUMENT", "FAILED_PRECONDITION", "UNAUTHENTICATED", "PERMISSION_DENIED",
  "RESOURCE_EXHAUSTED", "NOT_FOUND", "UNIMPLEMENTED", "UNAVAILABLE",
  "DEADLINE_EXCEEDED", "INTERNAL", "ABORTED",
];

function readRemoteError(value: unknown) {
  const text: string[] = [];
  let serviceStatus: string | undefined;
  let serviceCode: number | undefined;
  function visit(item: unknown, depth: number) {
    if (depth > 6) return;
    if (typeof item === "string") {
      const trimmed = item.trim();
      if (trimmed.length <= 24_000 && trimmed.startsWith("{")) {
        try {
          visit(JSON.parse(trimmed), depth + 1);
          return;
        } catch {
          // Some tools return prose rather than an error object.
        }
      }
      text.push(trimmed.slice(0, 4_000));
      return;
    }
    if (Array.isArray(item)) {
      for (const part of item.slice(0, 12) as unknown[]) visit(part, depth + 1);
      return;
    }
    const error = record(item);
    if (!error) return;
    serviceStatus ??= serviceStatuses.find((status) => status === error.status
      || status === error.reason || status === error.code);
    const code = error.code;
    if (typeof code === "number" && Number.isInteger(code) && ((code >= 1 && code <= 16) || (code >= 400 && code <= 599))) {
      serviceCode ??= code;
    }
    for (const field of ["error", "errors", "details", "message", "text", "structuredContent", "content"]) {
      visit(error[field], depth + 1);
    }
  }
  visit(value, 0);
  serviceStatus ??= serviceStatuses.find((status) => text.some((part) => new RegExp(`\\b${status}\\b`).test(part)));
  return { detail: [serviceStatus, serviceCode, ...text].join("\n"), serviceStatus, serviceCode };
}

export function remoteError(value: unknown, metadata: FailureDetails = {}): StitchError {
  const { detail, serviceStatus, serviceCode } = readRemoteError(value);
  const details = { ...metadata, serviceStatus, serviceCode };
  if (/(?:project type.{0,80}(?:unsupported|not (?:supported|compatible))|(?:unsupported|incompatible) project type|legacy (?:stitch )?project|(?:requires?|only supports?)\s+(?:a\s+)?(?:canvas project|DESIGN_V2)|project.{0,60}must be.{0,20}DESIGN_V2)/i.test(detail)) {
    return new StitchError("REQUEST", { ...details, reason: "PROJECT_TYPE_INCOMPATIBLE" });
  }
  if (/resource.exhausted|rate.limit|quota|too many requests|insufficient credits|credit limit|out of credits|\b429\b/i.test(detail)) {
    return new StitchError("QUOTA", { ...details, reason: "RESOURCE_EXHAUSTED_OR_RATE_LIMIT" });
  }
  if (/permission.denied|forbidden|\b403\b/i.test(detail)) {
    return new StitchError("AUTH", { ...details, reason: "PERMISSION_DENIED" });
  }
  if (/unauthenticated|auth(?:entication)?.failed|unauthorized|invalid api key|api.key.invalid|required authentication credential|\b401\b/i.test(detail)) {
    return new StitchError("AUTH", { ...details, reason: "UNAUTHENTICATED" });
  }
  if (/deadline.exceeded|timed out|\btimeout\b/i.test(detail)) {
    return new StitchError("TIMEOUT", { ...details, reason: "DEADLINE_EXCEEDED" });
  }
  if (details.rpcCode === -32602 || /invalid.argument|validation.error|invalid param/i.test(detail)) {
    return new StitchError("REQUEST", { ...details, reason: "INVALID_ARGUMENT" });
  }
  if (details.rpcCode === -32601 || serviceStatus === "UNIMPLEMENTED"
    || /(?:unknown|unrecognized) tool|method not found/i.test(detail)) {
    return new StitchError("REQUEST", { ...details, reason: "METHOD_OR_TOOL_NOT_FOUND" });
  }
  if (/not.found|does not exist/i.test(detail)) {
    return new StitchError("REQUEST", { ...details, reason: "NOT_FOUND" });
  }
  if (/unavailable/i.test(detail)) {
    return new StitchError("REQUEST", { ...details, reason: "UNAVAILABLE" });
  }
  if (serviceStatus === "INTERNAL" || serviceStatus === "ABORTED") {
    return new StitchError("REQUEST", { ...details, reason: serviceStatus });
  }
  const reason = serviceStatus === "FAILED_PRECONDITION" ? "FAILED_PRECONDITION" : "UNCLASSIFIED_REMOTE_ERROR";
  return new StitchError("REQUEST", { ...details, reason });
}

async function readResponse(
  response: Response,
  id: number,
  answer: (id: string | number, method: string) => Promise<void>,
) {
  const contentType = response.headers.get("content-type") ?? "";
  if (contentType.startsWith("application/json")) {
    return record(await response.json());
  }
  if (!contentType.startsWith("text/event-stream") || !response.body) {
    throw new StitchError("RESPONSE");
  }

  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  try {
    let pending = "";
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      pending += value;
      let boundary = /\r?\n\r?\n/.exec(pending);
      while (boundary) {
        const data = pending.slice(0, boundary.index).split(/\r?\n/)
          .filter((line) => line.startsWith("data:"))
          .map((line) => line.slice(5).replace(/^ /, ""))
          .join("\n");
        pending = pending.slice(boundary.index + boundary[0].length);
        if (data) {
          const reply = record(JSON.parse(data));
          if (reply?.id === id && ("result" in reply || "error" in reply)) return reply;
          if (reply?.jsonrpc === "2.0" && typeof reply.method === "string"
            && (typeof reply.id === "string" || typeof reply.id === "number")) {
            await answer(reply.id, reply.method);
          }
        }
        boundary = /\r?\n\r?\n/.exec(pending);
      }
    }
    throw new StitchError("RESPONSE");
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}

function firstScreenName(value: unknown, projectId: string): string {
  const output = record(value)?.outputComponents;
  if (!Array.isArray(output)) throw new StitchError("RESPONSE", { reason: "MISSING_OUTPUT_COMPONENTS" });
  for (const component of output as unknown[]) {
    const screens = record(record(component)?.design)?.screens;
    if (!Array.isArray(screens) || !screens.length) continue;
    const screen = record(screens[0]);
    const prefix = `projects/${projectId}/screens/`;
    const name = screen?.name;
    if (typeof name === "string" && name.startsWith(prefix) && /^[\w-]+$/.test(name.slice(prefix.length))) {
      return name;
    }
    const id = screen?.id;
    if (typeof id === "string" && /^[\w-]+$/.test(id)) return prefix + id;
    throw new StitchError("RESPONSE", { reason: "INVALID_SCREEN_RESOURCE" });
  }
  throw new StitchError("RESPONSE", { reason: "NO_SCREEN_RETURNED" });
}

type StitchSession = {
  projectId: string;
  call: (name: string, args: object, timeoutMs?: number) => Promise<Record<string, unknown>>;
  requestTool: (name: string, args: object, timeoutMs?: number) => Promise<ToolReply>;
  listPage: (cursor?: string) => Promise<Record<string, unknown>>;
};

type ToolReply = { result: Record<string, unknown>; details: FailureDetails };

function parseToolResult({ result, details }: ToolReply) {
  const structured = record(result.structuredContent);
  if (structured) return structured;
  const content: unknown[] = Array.isArray(result.content) ? result.content : [];
  const item = content.map(record).find((part) => part?.type === "text");
  try {
    if (typeof item?.text === "string") {
      const payload = record(JSON.parse(item.text));
      if (payload) return payload;
    }
  } catch {
    throw new StitchError("RESPONSE", details);
  }
  throw new StitchError("RESPONSE", details);
}

async function withStitchSession<T>(
  options: StitchOptions,
  run: (session: StitchSession) => Promise<T>,
  version?: "v2",
): Promise<T> {
  const env = options.env ?? process.env;
  const configuredKey = env.STITCH_API_KEY?.trim();
  if (!configuredKey) throw new StitchError("AUTH");
  const key = configuredKey;
  const projectId = env.STITCH_PROJECT_ID?.trim();
  if (!projectId || !/^\d+$/.test(projectId)) throw new StitchError("PROJECT");

  const requestTimeoutMs = options.timeoutMs ?? 300_000;
  const request = options.fetch ?? fetch;
  const headers = new Headers({
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    "x-goog-api-key": key,
  });
  let nextId = 1;

  function send(init: RequestInit) {
    return request(version ? `${endpoint}/${version}` : endpoint, { ...init, headers: new Headers(headers), redirect: "error" });
  }

  function checkStatus(response: Response) {
    const details = { kind: "http", httpStatus: response.status } as const;
    if (response.status === 404 && headers.has("mcp-session-id")) {
      headers.delete("mcp-session-id");
      throw new StitchError("SESSION", details);
    }
    if (response.status === 401 || response.status === 403) throw new StitchError("AUTH", details);
    if (response.status === 429) throw new StitchError("QUOTA", details);
    if (response.status === 408 || response.status === 504) throw new StitchError("TIMEOUT", details);
    if (!response.ok) throw new StitchError("REQUEST", details);
  }

  async function answer(id: string | number, method: string, signal: AbortSignal) {
    const result = method === "ping" ? { result: {} } : { error: { code: -32601, message: "Method not found" } };
    const response = await send({
      method: "POST", signal, body: JSON.stringify({ jsonrpc: "2.0", id, ...result }),
    });
    checkStatus(response);
    if (response.status !== 202) throw new StitchError("RESPONSE", { httpStatus: response.status });
  }

  async function post(method: string, params?: object, timeoutMs = requestTimeoutMs) {
    const id = method === "notifications/initialized" ? undefined : nextId++;
    const signal = AbortSignal.timeout(timeoutMs);
    let httpStatus: number | undefined;
    try {
      const response = await send({
        method: "POST",
        signal,
        body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
      });
      httpStatus = response.status;
      checkStatus(response);
      if (id === undefined) {
        if (response.status !== 202) throw new StitchError("RESPONSE");
        return;
      }

      const reply = await readResponse(response, id, (requestId, name) => answer(requestId, name, signal));
      if (reply?.jsonrpc !== "2.0" || reply.id !== id) throw new StitchError("RESPONSE");
      if (reply.error) {
        const code = record(reply.error)?.code;
        throw remoteError(reply.error, {
          kind: "json-rpc", rpcCode: typeof code === "number" && Number.isSafeInteger(code) ? code : undefined,
        });
      }
      const result = record(reply.result);
      if (!result) throw new StitchError("RESPONSE");
      return { result, httpStatus, sessionId: response.headers.get("mcp-session-id") };
    } catch (error) {
      if (error instanceof StitchError) throw new StitchError(error.code, { httpStatus, ...error.details });
      const causeCode = error instanceof Error ? record(error.cause)?.code : undefined;
      if (signal.aborted || causeCode === "UND_ERR_CONNECT_TIMEOUT" || causeCode === "UND_ERR_HEADERS_TIMEOUT"
        || causeCode === "UND_ERR_BODY_TIMEOUT" || causeCode === "ETIMEDOUT") {
        throw new StitchError("TIMEOUT", { kind: "timeout", httpStatus, timeoutMs });
      }
      if (error instanceof SyntaxError) throw new StitchError("RESPONSE", { httpStatus });
      throw new StitchError("REQUEST", { kind: "transport", httpStatus });
    }
  }

  async function requestTool(name: string, args: object, timeoutMs?: number): Promise<ToolReply> {
    const reply = await post("tools/call", { name, arguments: args }, timeoutMs).catch((error: unknown) => {
      if (!(error instanceof StitchError)) throw error;
      throw new StitchError(error.code, { ...error.details, tool: name });
    });
    const result = reply?.result;
    const details = { tool: name, httpStatus: reply?.httpStatus };
    if (!result) throw new StitchError("RESPONSE", details);
    if (result.isError) {
      throw remoteError(result, { ...details, kind: "mcp-tool" });
    }
    return { result, details };
  }

  async function call(name: string, args: object, timeoutMs?: number) {
    const reply = await requestTool(name, args, timeoutMs);
    const payload = parseToolResult(reply);
    if (name === "download_file" && [payload.html, payload.image].some(
      (value) => typeof value === "string" && value.includes(key),
    )) {
      throw new StitchError("RESPONSE", reply.details);
    }
    return payload;
  }

  async function listPage(cursor?: string) {
    const reply = await post("tools/list", cursor === undefined ? undefined : { cursor });
    if (!reply) throw new StitchError("RESPONSE");
    return reply.result;
  }

  try {
    await runStage(options, "mcp-initialize", async () => {
      const initialization = await post("initialize", {
        protocolVersion,
        capabilities: {},
        clientInfo: { name: "ai-design-harness", version: "0.1.0" },
      });
      const negotiated = initialization?.result.protocolVersion;
      if (negotiated !== protocolVersion && negotiated !== "2025-03-26") throw new StitchError("RESPONSE");
      headers.set("mcp-protocol-version", negotiated);
      const sessionId = initialization?.sessionId;
      if (sessionId !== null && sessionId !== undefined) {
        if (!/^[\x21-\x7e]+$/.test(sessionId)) throw new StitchError("RESPONSE");
        headers.set("mcp-session-id", sessionId);
      }
      if (!record(record(initialization?.result.capabilities)?.tools)) throw new StitchError("RESPONSE");
      await post("notifications/initialized");
    });
    return await run({ projectId, call, requestTool, listPage });
  } finally {
    if (headers.has("mcp-session-id")) {
      // Cleanup must not obscure the outcome of generation or verification.
      try {
        const response = await send({ method: "DELETE", signal: AbortSignal.timeout(3_000) });
        await response.body?.cancel();
      } catch {
        // The server can expire the session when explicit termination is unavailable.
      }
    }
  }
}

export async function checkStitchProject(options: StitchOptions = {}) {
  return withStitchSession(options, ({ projectId, call }) => runStage(options, "project-fetch", async () => {
    const name = `projects/${projectId}`;
    const project = await call("get_project", { name });
    if (project.name !== name) {
      throw new StitchError("RESPONSE", { tool: "get_project", reason: "UNEXPECTED_PROJECT_RESOURCE" });
    }
    return describeStitchProject(project);
  }));
}

export function describeStitchProject(project: unknown) {
  const type = record(project)?.projectType;
  const projectType = [
    "DESIGN_V2", "PROJECT_DESIGN", "TEXT_TO_UI", "TEXT_TO_UI_PRO", "TEXT_TO_UI_PRO_IMAGE_SPACE",
    "IMAGE_TO_UI", "IMAGE_TO_UI_PRO", "PROJECT_TYPE_UNSPECIFIED",
  ].find((known) => known === type) ?? "UNKNOWN";
  return { projectType };
}

const inspectedTools = {
  generate_screen_from_text: ["projectId", "prompt", "deviceType", "modelId"],
  get_project: ["name", "projectId"],
  get_screen: ["name", "projectId", "screenId"],
  download_file: ["name"],
  conversation_send_message: ["project_id", "text", "context_paths", "canvas_node_ids"],
  project_list: [],
  canvas_list: ["project_id"],
  file_get: ["project_id", "paths"],
} as const;
const schemaTypes = ["object", "string", "number", "integer", "array", "boolean", "null"];
const deviceTypes = ["DESKTOP", "MOBILE", "TABLET", "AGNOSTIC", "DEVICE_TYPE_UNSPECIFIED"];
const generationDeviceType = "DESKTOP";
const generationFields = ["projectId", "prompt", "deviceType"];

function compareGenerationInput(schema: Record<string, unknown> | undefined) {
  const properties = record(schema?.properties);
  if (!schema || schema.type !== "object" || !properties) return { status: "indeterminate" };
  const required: unknown[] = Array.isArray(schema.required) ? schema.required : [];
  const requiredNotSent = required.filter((field) => !generationFields.some((known) => known === field)).length;
  const missingDefinitions = generationFields.filter((field) => !Object.hasOwn(properties, field));
  const refusesString = generationFields.filter((field) => {
    const type = record(properties[field])?.type;
    return typeof type === "string" && type !== "string";
  });
  const deviceEnum = record(properties.deviceType)?.enum;
  const deviceRejected = Array.isArray(deviceEnum) && !deviceEnum.includes(generationDeviceType);
  const complex = [schema, ...generationFields.map((field) => record(properties[field]))]
    .some((part) => part && ["$ref", "allOf", "anyOf", "oneOf", "if", "not", "pattern", "format", "const", "minLength", "maxLength"]
      .some((key) => Object.hasOwn(part, key)))
    || ["projectId", "prompt"].some((field) => Array.isArray(record(properties[field])?.enum));
  const missingType = generationFields.some((field) => record(properties[field])?.type !== "string");
  const mismatch = requiredNotSent > 0 || refusesString.length > 0 || deviceRejected
    || (schema.additionalProperties === false && missingDefinitions.length > 0);
  const status = mismatch ? "mismatch" : complex || missingType ? "indeterminate" : "basic-match";
  return { status, requiredNotSent, missingDefinitions, refusesString, deviceRejected };
}

export function describeStitchTools(tools: unknown[]) {
  const found = new Map<string, Record<string, unknown>>();
  for (const entry of tools) {
    const tool = record(entry);
    if (tool && typeof tool.name === "string" && Object.hasOwn(inspectedTools, tool.name)) {
      found.set(tool.name, tool);
    }
  }
  return Object.entries(inspectedTools).map(([name, fields]) => {
    const tool = found.get(name);
    const schema = record(tool?.inputSchema);
    const properties = record(schema?.properties);
    const required: unknown[] = Array.isArray(schema?.required) ? schema.required : [];
    return {
      name,
      available: tool !== undefined,
      inputSchema: schema && {
        type: schema.type === "object" ? "object" : undefined,
        properties: fields.flatMap((field) => {
          if (!properties || !Object.hasOwn(properties, field)) return [];
          const definition = record(properties[field]);
          const values: unknown[] = Array.isArray(definition?.enum) ? definition.enum : [];
          return [{
            name: field,
            type: schemaTypes.find((type) => type === definition?.type),
            required: required.includes(field),
            ...(field === "deviceType" && values.length ? { enum: deviceTypes.filter((value) => values.includes(value)) } : {}),
          }];
        }),
        otherRequiredCount: required.filter((field) => !fields.some((known) => known === field)).length,
      },
      ...(name === "generate_screen_from_text" && tool ? { requestComparison: compareGenerationInput(schema) } : {}),
    };
  });
}

async function listStitchTools({ listPage }: StitchSession, options: StitchOptions) {
  return runStage(options, "tools-list", async () => {
    const tools: unknown[] = [];
    const cursors = new Set<string>();
    let cursor: string | undefined;
    do {
      const page = await listPage(cursor);
      if (!Array.isArray(page.tools)) throw new StitchError("RESPONSE");
      for (const tool of page.tools as unknown[]) tools.push(tool);
      const next = page.nextCursor;
      if (next !== undefined && (typeof next !== "string" || !next || cursors.has(next) || cursors.size >= 49)) {
        throw new StitchError("RESPONSE", { reason: "INVALID_TOOLS_PAGINATION" });
      }
      cursor = typeof next === "string" ? next : undefined;
      if (cursor) cursors.add(cursor);
    } while (cursor !== undefined);

    return tools;
  });
}

export async function inspectStitchTools(options: StitchOptions = {}) {
  return withStitchSession(options, async (session) => describeStitchTools(await listStitchTools(session, options)));
}

export async function generateStitchDesignV1(prompt: string, options: StitchOptions = {}) {
  const { screenName, html, png } = await withStitchSession(options, async ({ projectId, call, requestTool }) => {
    const generated = await runStage(options, "design-generate", () => {
      const override = (options.env ?? process.env).STITCH_GENERATION_TIMEOUT_MS;
      if (override !== undefined && (!/^\d+$/.test(override) || Number(override) < 1_000 || Number(override) > 900_000)) {
        throw new StitchError("CONFIG");
      }
      return requestTool(
        "generate_screen_from_text", { projectId, prompt, deviceType: generationDeviceType },
        override === undefined ? undefined : Number(override),
      );
    });
    const screenName = await runStage(options, "result-parse", () => {
      const payload = parseToolResult(generated);
      return firstScreenName(payload, projectId);
    });
    const screen = await runStage(options, "screen-fetch", () => call("get_screen", { name: screenName }));
    const prefix = `projects/${projectId}/files/`;

    async function download(field: unknown, format: "html" | "image") {
      if (field === undefined) return;
      const name = record(field)?.name;
      if (typeof name !== "string" || !name.startsWith(prefix) || !/^[\w-]+$/.test(name.slice(prefix.length))) {
        throw new StitchError("RESPONSE", { reason: "INVALID_FILE_RESOURCE" });
      }
      const result = await call("download_file", { name });
      const data = result[format];
      if (typeof data !== "string" || !data.trim()) {
        throw new StitchError("RESPONSE", { tool: "download_file", reason: "MISSING_FILE_CONTENT" });
      }
      return data;
    }

    const html = await runStage(options, "html-fetch", () => download(screen.htmlCode, "html"));
    const png = await runStage(options, "image-fetch", async () => {
      const encoded = await download(screen.screenshot, "image");
      if (encoded === undefined) return;
      const image = Buffer.from(encoded, "base64");
      if (!image.subarray(0, pngSignature.length).equals(pngSignature)
        || image.toString("base64").replace(/=+$/, "") !== encoded.replace(/=+$/, "")) {
        throw new StitchError("RESPONSE", { reason: "INVALID_PNG_CONTENT" });
      }
      return image;
    });
    return { screenName, html, png };
  });

  return runStage(options, "file-save", async () => {
    if (!html && !png) throw new StitchError("RESPONSE", { reason: "NO_DOWNLOADABLE_ASSETS" });
    const root = options.outputDirectory ?? artifactsDirectory;
    let directory: string | undefined;
    try {
      await mkdir(root, { recursive: true });
      directory = await mkdtemp(join(root, "stitch-"));
      const htmlPath = html ? join(directory, "screen.html") : undefined;
      const imagePath = png ? join(directory, "screen.png") : undefined;
      if (htmlPath && html) await writeFile(htmlPath, html, { flag: "wx" });
      if (imagePath && png) await writeFile(imagePath, png, { flag: "wx" });
      return { screenName, htmlPath, imagePath };
    } catch {
      if (directory) await rm(directory, { recursive: true, force: true }).catch(() => undefined);
      throw new StitchError("SAVE", { kind: "filesystem" });
    }
  });
}

const v2Tools = ["project_list", "canvas_list", "conversation_send_message", "file_get"] as const;
type V2Tool = typeof v2Tools[number];

function apiKeyOf(options: StitchOptions) {
  return (options.env ?? process.env).STITCH_API_KEY?.trim() ?? "";
}

async function v2Schemas(session: StitchSession, options: StitchOptions) {
  const tools = await listStitchTools(session, options);
  return new Map(v2Tools.map((name) => {
    const tool = tools.map(record).find((item) => item?.name === name);
    return [name, record(tool?.inputSchema)] as const;
  }));
}

export async function inspectStitchV2Schemas(options: StitchOptions = {}) {
  return withStitchSession(options, async (session) => {
    const key = apiKeyOf(options);
    const redact = (value: string) => key ? value.replaceAll(key, "[redacted]") : value;
    const schemas = [...await v2Schemas(session, options)].map(([name, inputSchema]) => ({ name, inputSchema }));
    // Redact the configured credential even if it appears in a description, default or property name.
    return JSON.parse(JSON.stringify(schemas, (_name, value: unknown): unknown => {
      if (typeof value === "string") return redact(value);
      const obj = record(value);
      return obj && Object.keys(obj).some((name) => key && name.includes(key))
        ? Object.fromEntries(Object.entries(obj).map(([name, entry]) => [redact(name), entry])) : value;
    })) as unknown;
  }, "v2");
}

async function v2Client(session: StitchSession, options: StitchOptions) {
  const schemas = await v2Schemas(session, options);
  function input(tool: V2Tool, args: Record<string, string | string[]>) {
    const schema = schemas.get(tool);
    const properties = record(schema?.properties) ?? {};
    if (!schema || schema.type !== "object") {
      throw new StitchError("RESPONSE", { tool, reason: "V2_INPUT_SCHEMA_UNAVAILABLE" });
    }
    const required: unknown[] = Array.isArray(schema.required) ? schema.required : [];
    const sent = Object.fromEntries(Object.entries(args).map(([name, value]) => {
      const snake = name.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`);
      return [Object.hasOwn(properties, name) ? name : snake, value];
    }));
    if (required.some((name) => typeof name !== "string" || !Object.hasOwn(sent, name))
      || Object.keys(sent).some((name) => !Object.hasOwn(properties, name))) {
      throw new StitchError("RESPONSE", { tool, reason: "V2_INPUT_SCHEMA_MISMATCH" });
    }
    return sent;
  }
  const call = (tool: V2Tool, args: Record<string, string | string[]> = {}, timeout?: number) =>
    session.call(tool, input(tool, args), timeout);

  async function rows(tool: "project_list" | "canvas_list", args: Record<string, string>, fields: string[]) {
    const items: Record<string, unknown>[] = [];
    const seen = new Set<string>();
    let token: string | undefined;
    do {
      const result = await call(tool, token ? { ...args, pageToken: token } : args);
      const rows = fields.map((field) => result[field]).find(Array.isArray);
      if (!Array.isArray(rows)) throw new StitchError("RESPONSE", { tool, reason: "V2_LIST_SHAPE_UNKNOWN" });
      for (const row of rows as unknown[]) {
        const item = record(row);
        if (!item) throw new StitchError("RESPONSE", { tool, reason: "V2_LIST_SHAPE_UNKNOWN" });
        items.push(item);
      }
      const next = result.nextPageToken ?? result.next_page_token;
      if (next !== undefined && next !== "" && (typeof next !== "string" || seen.has(next) || seen.size >= 49)) {
        throw new StitchError("RESPONSE", { tool, reason: "V2_LIST_PAGINATION_INVALID" });
      }
      token = typeof next === "string" && next ? next : undefined;
      if (token) seen.add(token);
    } while (token);
    return items;
  }
  return { call, rows, input, projectId: session.projectId };
}

function projectPath(value: unknown, key: string): value is string {
  return typeof value === "string" && value.length <= 512 && !value.includes(key)
    && value.split("/").every((segment) => /^[\w.-]+$/.test(segment) && segment !== "." && segment !== "..");
}

async function findV2Project(client: Awaited<ReturnType<typeof v2Client>>) {
  const project = (await client.rows("project_list", {}, ["projects"])).find((value) =>
    value.name === `projects/${client.projectId}` || [value.projectId, value.project_id, value.id].includes(client.projectId));
  if (!project) throw new StitchError("PROJECT", { tool: "project_list", reason: "V2_PROJECT_NOT_LISTED" });
  const type = project.projectType ?? project.project_type;
  if (typeof type === "string" && type !== "DESIGN_V2") {
    throw new StitchError("PROJECT", { tool: "project_list", reason: "PROJECT_TYPE_INCOMPATIBLE" });
  }
}

type CanvasNode = { id: string; path?: string; screen: boolean; imagePath?: string; title?: string };

function safeTitle(value: unknown, key: string) {
  return typeof value === "string" && value.length > 0 && value.length <= 100 && !value.includes(key)
    && /^[\p{L}\p{N}\p{M} .,_()\-]+$/u.test(value) && !/[\p{L}\p{N}]{40,}/u.test(value)
    && !/api.?key|token|password|secret|credential/i.test(value) ? value : undefined;
}

function uriKind(value: unknown, key: string) {
  if (typeof value !== "string" || !value) return "missing";
  if (projectPath(value, key)) return "relative-path";
  if (/^https?:\/\//i.test(value)) return "http-url";
  return "other";
}

// Show field names and value types, never response text or arbitrary values.
function responseShape(value: unknown, key: string, projectId: string, depth = 0): unknown {
  if (depth >= 8) return "depth-limit";
  if (Array.isArray(value)) return { type: "array", length: value.length,
    items: value.slice(0, 3).map((item: unknown) => responseShape(item, key, projectId, depth + 1)) };
  const obj = record(value);
  if (!obj) return value === null ? "null" : typeof value;
  return Object.fromEntries(Object.entries(obj).slice(0, 100).map(([name, item]) => [
    /^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(name) && !name.includes(key) && !name.includes(projectId)
      && !/key|token|secret|password|credential|authorization/i.test(name) ? name : "[redacted-field]",
    responseShape(item, key, projectId, depth + 1),
  ]));
}

export async function inspectStitchV2Canvas(options: StitchOptions = {}) {
  return withStitchSession(options, async (session) => {
    const client = await v2Client(session, options);
    const args = client.input("canvas_list", { projectId: session.projectId });
    const reply = await runStage(options, "screen-fetch", () => session.requestTool("canvas_list", args));
    const result = reply.result;
    const part = Array.isArray(result.content) ? result.content.map(record).find((entry) => entry?.type === "text") : undefined;
    let parsed: unknown;
    if (typeof part?.text === "string") {
      try { parsed = JSON.parse(part.text) as unknown; } catch { parsed = undefined; }
    }
    const payload = record(result.structuredContent ?? parsed);
    const nodes = Array.isArray(payload?.canvasNodes) ? payload.canvasNodes.map(record).filter(Boolean) : [];
    const key = apiKeyOf(options);
    return {
      envelope: responseShape(result, apiKeyOf(options), session.projectId),
      shape: responseShape(result.structuredContent ?? parsed, apiKeyOf(options), session.projectId),
      identitySummary: {
        distinctCanvasIds: new Set(nodes.map((node) => node?.canvasId).filter((value) => typeof value === "string" && value)).size,
        distinctNames: new Set(nodes.map((node) => node?.name).filter((value) => typeof value === "string" && value)).size,
      },
      canvasSummary: nodes.map((node) => ({
        sourceType: node?.sourceType === "SCREEN" ? "SCREEN" : "OTHER_OR_MISSING",
        sourceUriKind: uriKind(node?.sourceUri, key),
        namePresent: typeof node?.name === "string" && node.name.length > 0,
        canvasIdPresent: typeof node?.canvasId === "string" && node.canvasId.length > 0,
      })),
    };
  }, "v2");
}

async function canvasSnapshot(client: Awaited<ReturnType<typeof v2Client>>, key: string): Promise<CanvasNode[]> {
  const nodes = await client.rows("canvas_list", { projectId: client.projectId }, ["nodes", "canvasNodes", "canvas_nodes"]);
  return nodes.flatMap((node) => {
    const path = node.sourceUri ?? node.source_uri;
    const screen = (node.sourceType ?? node.source_type) === "SCREEN";
    // canvasId is shared by a canvas and is not assumed to identify a screen.
    // Use an opaque digest of the returned resource name without exposing its value.
    const name = node.name;
    const legacyId = node.id ?? node.nodeId ?? node.node_id ?? node.canvasNodeId ?? node.canvas_node_id;
    const id = typeof name === "string" && name.length > 0 && name.length <= 2048 && !name.includes(key)
      ? `node-${createHash("sha256").update(name).digest("hex")}` : legacyId;
    const image = node.screenshotUri ?? node.screenshot_uri;
    if (typeof id !== "string" || !/^[\w-]+$/.test(id) || id.includes(key)) {
      // Do not accept an incomplete baseline for existing screens.
      if (screen) throw new StitchError("RESPONSE", { tool: "canvas_list", reason: "V2_SCREEN_SHAPE_UNKNOWN" });
      return [];
    }
    return [{ id, path: projectPath(path, key) ? path : undefined, screen, title: safeTitle(node.title, key),
      imagePath: projectPath(image, key) ? image : undefined }];
  });
}

export async function listStitchV2Screens(options: StitchOptions = {}) {
  return withStitchSession(options, async (session) => {
    const client = await v2Client(session, options);
    return runStage(options, "screen-fetch", async () =>
      (await canvasSnapshot(client, apiKeyOf(options))).filter((node) => node.screen)
        .map((node) => ({ id: node.id, title: node.title, sourceUriKind: node.path ? "relative-path" : "unsupported-or-missing" })));
  }, "v2");
}

const diagnosticMimes = ["text/html", "text/plain", "image/png", "application/json", "application/octet-stream"];

function fileDiagnosticShape(value: unknown, key: string, projectId: string, depth = 0, field = ""): unknown {
  if (depth >= 8) return "depth-limit";
  if (Array.isArray(value)) return { type: "array", length: value.length,
    items: value.slice(0, 3).map((item: unknown) => fileDiagnosticShape(item, key, projectId, depth + 1)) };
  const obj = record(value);
  if (obj) return Object.fromEntries(Object.entries(obj).slice(0, 100).map(([name, item]) => [
    /^[A-Za-z_][A-Za-z0-9_]{0,39}$/.test(name) && !name.includes(key) && !name.includes(projectId)
      && !/key|token|secret|password|credential|authorization/i.test(name) ? name : "[redacted-field]",
    fileDiagnosticShape(item, key, projectId, depth + 1, name),
  ]));
  if (typeof value !== "string") return value === null ? "null" : typeof value;
  if (/^(mimeType|mime_type|contentType|content_type)$/i.test(field)) {
    return { type: "string", mime: diagnosticMimes.includes(value.toLowerCase()) ? value.toLowerCase() : "other" };
  }
  if (field === "type") {
    return { type: "string", contentType: ["text", "image", "audio", "resource", "resource_link"].includes(value)
      ? value : "other" };
  }
  if (field === "encoding") {
    return { type: "string", encoding: ["base64", "utf-8", "utf8"].includes(value.toLowerCase())
      ? value.toLowerCase() : "other" };
  }
  const trimmed = value.trim();
  let format = "string";
  if (/^https?:\/\//i.test(trimmed)) format = "url";
  else if (/^\s*(?:<!doctype\s+html|<html\b)/i.test(value)) format = "html-like";
  else if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try { JSON.parse(trimmed); format = "json-text"; } catch { /* Keep the generic classification. */ }
  } else if (trimmed.length >= 16 && trimmed.length % 4 === 0 && /^[A-Za-z0-9+/]+={0,2}$/.test(trimmed)) {
    format = "base64-like";
  }
  return { type: "string", format };
}

export async function inspectStitchV2File(id: string, options: StitchOptions = {}) {
  const key = apiKeyOf(options);
  if (!/^[\w-]+$/.test(id) || (key && id.includes(key))) throw new StitchError("CONFIG");
  return withStitchSession(options, async (session) => {
    const client = await v2Client(session, options);
    await runStage(options, "project-fetch", () => findV2Project(client));
    const nodes = await runStage(options, "screen-fetch", () => canvasSnapshot(client, key));
    const matches = nodes.filter((node) => node.screen && node.id === id);
    if (matches.length !== 1) throw new StitchError("RESPONSE", { stage: "screen-fetch",
      reason: matches.length ? "AMBIGUOUS_SCREENS" : "SCREEN_ID_NOT_FOUND" });
    const screen = matches[0];
    if (!screen?.path) throw new StitchError("RESPONSE", { stage: "screen-fetch", reason: "UNSUPPORTED_SOURCE_URI" });
    async function inspect(path: string, stage: "html-fetch" | "image-fetch") {
      const args = client.input("file_get", { projectId: session.projectId, paths: [path] });
      const { result } = await runStage(options, stage, () => session.requestTool("file_get", args));
      const content: unknown[] = Array.isArray(result.content) ? result.content : [];
      const parsedText = content.slice(0, 3).map((item) => {
        const text = record(item)?.text;
        if (typeof text !== "string") return undefined;
        try { return fileDiagnosticShape(JSON.parse(text) as unknown, key, session.projectId); }
        catch { return undefined; }
      });
      return {
        structuredContent: fileDiagnosticShape(result.structuredContent, key, session.projectId),
        content: fileDiagnosticShape(result.content, key, session.projectId),
        parsedText,
      };
    }
    const html = await inspect(screen.path, "html-fetch");
    const image = screen.imagePath ? await inspect(screen.imagePath, "image-fetch") : { status: "not-advertised" };
    return { html, image };
  }, "v2");
}

type Baseline = { projectId: string; ids: string[]; paths: string[] };

async function doV2(prompt: string | undefined, run: string | undefined, options: StitchOptions, selectedId?: string) {
  const key = apiKeyOf(options);
  const root = options.outputDirectory ?? artifactsDirectory;
  let directory: string | undefined;
  try {
    return await withStitchSession(options, async (session) => {
      const client = await v2Client(session, options);
      await runStage(options, "project-fetch", () => findV2Project(client));
      const { projectId } = session;
      if (projectId.includes(key)) throw new StitchError("PROJECT");
      // Verify the write and retrieval argument shapes before sending the prompt.
      client.input("file_get", { projectId, paths: [] });
      let baseline: Baseline;
      if (selectedId !== undefined) {
        if (!/^[\w-]+$/.test(selectedId) || selectedId.includes(key)) throw new StitchError("CONFIG");
        baseline = { projectId, ids: [], paths: [] };
        await runStage(options, "directory-create", async () => {
          try {
            await mkdir(root, { recursive: true });
            directory = await mkdtemp(join(root, "stitch-v2-"));
          } catch { throw new StitchError("SAVE", { kind: "filesystem" }); }
        });
      } else if (run !== undefined) {
        if (!/^stitch-v2-[\w-]{6}$/.test(run)) throw new StitchError("CONFIG", { reason: "INVALID_V2_RUN" });
        directory = join(root, run);
        try {
          const stored = record(JSON.parse(await readFile(join(directory, "baseline.json"), "utf8")));
          if (stored?.projectId !== projectId || !Array.isArray(stored.ids) || !Array.isArray(stored.paths)
            || !stored.ids.every((id: unknown) => typeof id === "string")
            || !stored.paths.every((path: unknown) => typeof path === "string")) throw new StitchError("PROJECT");
          baseline = { projectId, ids: stored.ids, paths: stored.paths };
        } catch (error) {
          if (error instanceof StitchError) throw error;
          throw new StitchError("SAVE", { reason: "V2_BASELINE_UNAVAILABLE" });
        }
      } else {
        if (prompt === undefined) throw new StitchError("RESPONSE");
        const argumentsForGeneration = { projectId, text: prompt };
        client.input("conversation_send_message", argumentsForGeneration);
        const value = (options.env ?? process.env).STITCH_GENERATION_TIMEOUT_MS;
        if (value !== undefined && (!/^\d+$/.test(value) || Number(value) < 1_000 || Number(value) > 900_000)) {
          throw new StitchError("CONFIG");
        }
        const before = await runStage(options, "screen-fetch", () => canvasSnapshot(client, key));
        if (before.some((node) => node.screen && !node.path)) {
          throw new StitchError("RESPONSE", { tool: "canvas_list", reason: "UNSUPPORTED_SOURCE_URI" });
        }
        baseline = { projectId, ids: before.map((node) => node.id), paths: before.flatMap((node) =>
          [node.path, node.imagePath].filter((path): path is string => path !== undefined)) };
        await runStage(options, "directory-create", async () => {
          try {
            await mkdir(root, { recursive: true });
            directory = await mkdtemp(join(root, "stitch-v2-"));
          } catch {
            throw new StitchError("SAVE", { kind: "filesystem" });
          }
        });
        const baselineDirectory = directory;
        if (!baselineDirectory) throw new StitchError("SAVE", { kind: "filesystem" });
        await runStage(options, "baseline-save", async () => {
          try { await writeFile(join(baselineDirectory, "baseline.json"), JSON.stringify(baseline), { flag: "wx" }); }
          catch { throw new StitchError("SAVE", { kind: "filesystem" }); }
        });
        // On timeout, reconciliation is read-only. Keep the baseline for a later --resume.
        try {
          await runStage(options, "design-generate", () => client.call(
            "conversation_send_message", argumentsForGeneration, value === undefined ? undefined : Number(value),
          ));
        } catch (error) {
          if (!(error instanceof StitchError) || error.code !== "TIMEOUT") throw error;
        }
      }
      if (!directory) throw new StitchError("SAVE");
      const output = directory;
      const nodes = await runStage(options, "screen-fetch", () => canvasSnapshot(client, key));
      if (selectedId !== undefined && nodes.some((node) => node.screen && node.id === selectedId && !node.path)) {
        throw new StitchError("RESPONSE", { stage: "screen-fetch", reason: "UNSUPPORTED_SOURCE_URI" });
      }
      const fresh = nodes.filter((item) => item.screen && (selectedId === undefined || item.id === selectedId) && !baseline.ids.includes(item.id)
        && item.path !== undefined && !baseline.paths.includes(item.path) && /\.html?$/i.test(item.path));
      const screen = fresh[0];
      if (!screen) throw selectedId === undefined ? new StitchError("PENDING", { stage: "screen-fetch" })
        : new StitchError("RESPONSE", { stage: "screen-fetch", reason: "SCREEN_ID_NOT_FOUND" });
      if (fresh.length > 1) throw new StitchError("RESPONSE", { stage: "screen-fetch", reason: "AMBIGUOUS_NEW_SCREENS" });
      if (!screen.path) throw new StitchError("RESPONSE", { stage: "screen-fetch", reason: "UNSUPPORTED_SOURCE_URI" });
      const screenPath = screen.path;
      // A nearby file does not prove that it is this screen's screenshot.
      const candidate = screen.imagePath;
      const imagePath = candidate && !baseline.paths.includes(candidate) ? candidate : undefined;
      async function file(path: string, expectedMime: "text/html" | "image/png") {
        const result = await client.call("file_get", { projectId, paths: [path] });
        const entries = result.fileEntries ?? result.files ?? result.entries;
        if (!Array.isArray(entries)) throw new StitchError("RESPONSE", { tool: "file_get", reason: "V2_FILES_SHAPE_UNKNOWN" });
        if (entries.length !== 1) throw new StitchError("RESPONSE", { tool: "file_get", reason: "UNEXPECTED_FILE_COUNT" });
        const entry = record(entries[0]);
        if (entry?.path !== path) throw new StitchError("RESPONSE", { tool: "file_get", reason: "FILE_PATH_MISMATCH" });
        if (typeof entry.mimeType !== "string" || entry.mimeType.split(";", 1)[0]?.trim().toLowerCase() !== expectedMime) {
          throw new StitchError("RESPONSE", { tool: "file_get", reason: "FILE_MIME_MISMATCH" });
        }
        return entry.content;
      }
      const assets = await runStage(options, "html-fetch", async () => {
        const html = await file(screenPath, "text/html");
        if (typeof html !== "string" || !html.trim() || html.includes(key)) {
          throw new StitchError("RESPONSE", { tool: "file_get", reason: "MISSING_FILE_CONTENT" });
        }
        if (!/<(?:!doctype\s+html\b|html\b|head\b|body\b|main\b|div\b)/i.test(html)) {
          throw new StitchError("RESPONSE", { tool: "file_get", reason: "INVALID_HTML_CONTENT" });
        }
        return html;
      });
      let imageFailure: Readonly<FailureDetails> | undefined = imagePath ? undefined : { reason: "IMAGE_NOT_ADVERTISED" };
      const png = await runStage(options, "image-fetch", async () => {
        if (!imagePath) return;
        const data = await file(imagePath, "image/png");
        if (typeof data !== "string" || data.includes(key)) {
          throw new StitchError("RESPONSE", { tool: "file_get", reason: "MISSING_IMAGE_CONTENT" });
        }
        // Only save byte-verified PNGs. Never fetch a URL from tool output.
        const bytes = Buffer.from(data, "base64");
        if (bytes.subarray(0, pngSignature.length).equals(pngSignature)
          && bytes.toString("base64").replace(/=+$/, "") === data.replace(/=+$/, "")) return bytes;
        throw new StitchError("RESPONSE", { tool: "file_get", reason: "UNSUPPORTED_IMAGE_CONTENT" });
      }).catch((error: unknown) => {
        if (!(error instanceof StitchError)) throw error;
        imageFailure = error.details;
        return undefined;
      });
      return runStage(options, "file-save", async () => {
        const htmlPath = join(output, "screen.html");
        const savedImagePath = png ? join(output, "screen.png") : undefined;
        const metadataPath = join(output, "metadata.json");
        const missing = png ? [] : ["image"];
        const written: string[] = [];
        try {
          const files: [string, string | Buffer][] = [[htmlPath, assets]];
          if (savedImagePath && png) files.push([savedImagePath, png]);
          files.push([metadataPath, JSON.stringify({
            provider: "stitch", mcpVersion: "v2", projectId, screenId: screen.id,
            status: png ? "complete" : "partial", files: png ? ["screen.html", "screen.png"] : ["screen.html"],
            missing, imageFailure,
          }, null, 2) + "\n"]);
          for (const [path, data] of files) {
            await writeFile(path, data, { flag: "wx" });
            written.push(path);
          }
        } catch {
          for (const path of written) await rm(path, { force: true }).catch(() => undefined);
          throw new StitchError("SAVE", { kind: "filesystem" });
        }
        return { screenName: screen.id, htmlPath, imagePath: savedImagePath, metadataPath, missing, imageFailure };
      });
    }, "v2");
  } catch (error) {
    if (!directory || !(error instanceof StitchError)) throw error;
    throw new StitchError(error.code, { ...error.details, run: basename(directory) });
  }
}

export function generateStitchDesign(prompt: string, options: StitchOptions = {}) {
  return doV2(prompt, undefined, options);
}

export function resumeStitchV2(run: string, options: StitchOptions = {}) {
  return doV2(undefined, run, options);
}

export function fetchStitchV2Screen(id: string, options: StitchOptions = {}) {
  return doV2(undefined, undefined, options, id);
}
