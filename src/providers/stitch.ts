import { lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { crc32, inflateSync } from "node:zlib";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const endpoint = "https://stitch.googleapis.com/mcp";
const protocolVersion = "2025-06-18";
const artifactsDirectory = fileURLToPath(new URL("../../artifacts/", import.meta.url));
const pngSignature = Buffer.from("89504e470d0a1a0a", "hex");
const maxBodyBytes = 30 * 1024 * 1024;
const maxSessionBytes = 160 * 1024 * 1024;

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
  confirmGeneratedScreen?: (id: string) => Promise<string | undefined>;
  env?: Partial<Record<"STITCH_API_KEY" | "STITCH_PROJECT_ID" | "STITCH_GENERATION_TIMEOUT_MS", string>>;
  fetch?: typeof fetch;
  timeoutMs?: number;
  // Callers may impose smaller budgets, never raise the transport ceilings.
  bodyLimitBytes?: number;
  sessionLimitBytes?: number;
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
    void response.body?.cancel().catch(() => undefined);
    throw new StitchError("RESPONSE");
  }

  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  try {
    let pending = "";
    const separator = /\r?\n\r?\n/g;
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      // A split CRLF/CRLF separator can start in the previous three characters.
      separator.lastIndex = Math.max(0, pending.length - 3);
      pending += value;
      let boundary = separator.exec(pending);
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
        separator.lastIndex = 0;
        boundary = separator.exec(pending);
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
  const bodyLimit = options.bodyLimitBytes ?? maxBodyBytes;
  const sessionLimit = options.sessionLimitBytes ?? maxSessionBytes;
  if (!Number.isSafeInteger(bodyLimit) || bodyLimit < 1 || bodyLimit > maxBodyBytes
    || !Number.isSafeInteger(sessionLimit) || sessionLimit < 1 || sessionLimit > maxSessionBytes) {
    throw new StitchError("CONFIG");
  }
  // One budget per MCP session, including initialization, pagination and all tool replies.
  let received = 0;
  const headers = new Headers({
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    "x-goog-api-key": key,
  });
  let nextId = 1;

  async function send(init: RequestInit, readBody = false) {
    const response = await request(version ? `${endpoint}/${version}` : endpoint,
      { ...init, headers: new Headers(headers), redirect: "error" });
    if (!response.body) return response;
    if (!response.ok || !readBody) {
      void response.body.cancel().catch(() => undefined);
      return response;
    }
    let bytes = 0;
    const body = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        bytes += chunk.byteLength;
        received += chunk.byteLength;
        if (received > sessionLimit) throw new StitchError("RESPONSE", { reason: "TOTAL_BODY_LIMIT" });
        if (bytes > bodyLimit) throw new StitchError("RESPONSE", { reason: "BODY_LIMIT" });
        controller.enqueue(chunk);
      },
    }), { signal: init.signal ?? undefined });
    return new Response(body, { status: response.status, headers: response.headers });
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
      }, id !== undefined);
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
        await send({ method: "DELETE", signal: AbortSignal.timeout(3_000) });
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

async function v2Schemas(session: StitchSession, options: StitchOptions, listed?: unknown[]) {
  const tools = listed ?? await listStitchTools(session, options);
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

async function v2Client(session: StitchSession, options: StitchOptions, listed?: unknown[]) {
  const schemas = await v2Schemas(session, options, listed);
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
  if ([project.projectId, project.project_id].some(id => id !== undefined && id !== client.projectId)
    || (typeof project.name === "string" && project.name.startsWith("projects/") && project.name !== `projects/${client.projectId}`)) {
    throw new StitchError("PROJECT", { tool: "project_list", reason: "PROJECT_MISMATCH" });
  }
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
    if (screen && ([node.projectId, node.project_id].some(id => id !== undefined && id !== client.projectId)
      || (typeof name === "string" && name.startsWith("projects/") && !name.startsWith(`projects/${client.projectId}/`)))) {
      throw new StitchError("PROJECT", { tool: "canvas_list", reason: "PROJECT_MISMATCH" });
    }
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

// Supported screenshot subset: non-interlaced 8-bit RGB/RGBA.
function verifyScreenshot(bytes: Buffer) {
  const invalid = () => new StitchError("RESPONSE", { reason: "INVALID_SCREENSHOT" });
  if (bytes.length < 45 || !bytes.subarray(0, 8).equals(pngSignature)) throw invalid();
  const width = bytes.readUInt32BE(16);
  const height = bytes.readUInt32BE(20);
  if (!width || !height || width > 10000 || height > 10000 || bytes[24] !== 8
    || ![2, 6].includes(bytes[25]) || bytes[26] || bytes[27] || bytes[28]) throw invalid();
  const stride = 1 + width * (bytes[25] === 2 ? 3 : 4);
  if (height * stride > 64 * 1024 * 1024) throw invalid();
  const chunks: Buffer[] = [];
  for (let at = 8; at + 12 <= bytes.length;) {
    const size = bytes.readUInt32BE(at);
    const end = at + size + 8;
    const type = bytes.toString("latin1", at + 4, at + 8);
    if (end + 4 > bytes.length || crc32(bytes.subarray(at + 4, end)) !== bytes.readUInt32BE(end)
      || (at === 8 && (type !== "IHDR" || size !== 13))) throw invalid();
    if (type === "IDAT") chunks.push(bytes.subarray(at + 8, end));
    else if (type === "IEND") {
      if (size || end + 4 !== bytes.length) throw invalid();
      let pixels;
      try { pixels = inflateSync(Buffer.concat(chunks), { maxOutputLength: stride * height }); }
      catch { throw invalid(); }
      if (pixels.length !== stride * height) throw invalid();
      for (let i = 0; i < pixels.length; i += stride) if (pixels[i] > 4) throw invalid();
      return { width, height };
    } else if (at !== 8 && !/^[a-z]/.test(type)) throw invalid();
    at = end + 4;
  }
  throw invalid();
}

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
      const fresh = nodes.filter(item => item.screen && (selectedId === undefined || item.id === selectedId)
        && !baseline.ids.includes(item.id));
      const screen = fresh[0];
      if (!screen) throw selectedId === undefined ? new StitchError("PENDING", { stage: "screen-fetch" })
        : new StitchError("RESPONSE", { stage: "screen-fetch", reason: "SCREEN_ID_NOT_FOUND" });
      if (fresh.length > 1 || nodes.some(n => n !== screen && n.screen && n.path === screen.path)) {
        throw new StitchError("RESPONSE", { stage: "screen-fetch", reason: "AMBIGUOUS_NEW_SCREENS" });
      }
      if (!screen.path || !/\.html?$/i.test(screen.path) || baseline.paths.includes(screen.path)) {
        throw new StitchError("RESPONSE", { stage: "screen-fetch", reason: "UNSUPPORTED_SOURCE_URI" });
      }
      if (selectedId === undefined && options.confirmGeneratedScreen
        && await options.confirmGeneratedScreen(screen.id) !== screen.id) {
        throw new StitchError("RESPONSE", { stage: "screen-fetch", reason: "SCREEN_CONFIRMATION_REQUIRED" });
      }
      const screenPath = screen.path;
      // A nearby file does not prove that it is this screen's screenshot.
      const candidate = screen.imagePath;
      const imagePath = candidate && /\.png$/i.test(candidate) && !baseline.paths.includes(candidate)
        && candidate.slice(0, candidate.lastIndexOf("/") + 1) === screenPath.slice(0, screenPath.lastIndexOf("/") + 1)
        && !nodes.some(n => n !== screen && (n.imagePath === candidate || n.path === candidate))
        ? candidate : undefined;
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
        return entry;
      }
      const assets = await runStage(options, "html-fetch", async () => {
        const entry = await file(screenPath, "text/html");
        const html = entry.content;
        if (typeof html !== "string" || !html.trim() || html.includes(key)) {
          throw new StitchError("RESPONSE", { tool: "file_get", reason: "MISSING_FILE_CONTENT" });
        }
        if (!/<(?:!doctype\s+html\b|html\b|head\b|body\b|main\b|div\b)/i.test(html)) {
          throw new StitchError("RESPONSE", { tool: "file_get", reason: "INVALID_HTML_CONTENT" });
        }
        const sizeBytes = Buffer.byteLength(html);
        if (sizeBytes > 10 * 1024 * 1024) throw new StitchError("RESPONSE", { reason: "HTML_SIZE_LIMIT" });
        if (entry.contentSizeBytes !== undefined && entry.contentSizeBytes !== String(sizeBytes)) {
          throw new StitchError("RESPONSE", { reason: "HTML_SIZE_MISMATCH" });
        }
        return { html, sizeBytes, sha256: createHash("sha256").update(html).digest("hex") };
      });
      let imageFailure: Readonly<FailureDetails> | undefined = imagePath ? undefined
        : { reason: candidate ? "IMAGE_PATH_MISMATCH" : "IMAGE_NOT_ADVERTISED" };
      const png = await runStage(options, "image-fetch", async () => {
        if (!imagePath) return;
        const entry = await file(imagePath, "image/png");
        const data = entry.content;
        if (typeof data !== "string" || data.includes(key)) {
          throw new StitchError("RESPONSE", { tool: "file_get", reason: "MISSING_IMAGE_CONTENT" });
        }
        // Only save byte-verified PNGs. Never fetch a URL from tool output.
        if (data.length > 13981016) throw new StitchError("RESPONSE", { reason: "IMAGE_SIZE_LIMIT" });
        const bytes = Buffer.from(data, "base64");
        if (bytes.length > 10 * 1024 * 1024) throw new StitchError("RESPONSE", { reason: "IMAGE_SIZE_LIMIT" });
        if (!bytes.includes(key)
          && (entry.contentSizeBytes === undefined || entry.contentSizeBytes === String(bytes.length))
          && bytes.toString("base64") === data) {
          return { bytes, dimensions: verifyScreenshot(bytes), sha256: createHash("sha256").update(bytes).digest("hex") };
        }
        throw new StitchError("RESPONSE", { tool: "file_get", reason: "UNSUPPORTED_IMAGE_CONTENT" });
      }).catch((error: unknown) => {
        if (!(error instanceof StitchError) || (error.code === "RESPONSE" && error.details.reason?.endsWith("_LIMIT"))) throw error;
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
          const files: [string, string | Buffer][] = [[htmlPath, assets.html]];
          if (savedImagePath && png) files.push([savedImagePath, png.bytes]);
          files.push([metadataPath, JSON.stringify({
            provider: "stitch", mcpVersion: "v2", projectId, screenId: screen.id,
            sourceHtmlPath: screenPath, htmlSha256: assets.sha256, htmlSizeBytes: assets.sizeBytes,
            status: png ? "complete" : "partial", files: png ? ["screen.html", "screen.png"] : ["screen.html"],
            missing, imageFailure,
          }, null, 2) + "\n"]);
          for (const [path, data] of files) {
            await writeFile(path, data, { flag: "wx" });
            written.push(path);
            const digest = path === htmlPath ? assets.sha256 : path === savedImagePath ? png?.sha256 : undefined;
            if (digest && createHash("sha256").update(await readFile(path)).digest("hex") !== digest) throw new StitchError("SAVE");
          }
        } catch {
          for (const path of written) await rm(path, { force: true }).catch(() => undefined);
          throw new StitchError("SAVE", { kind: "filesystem" });
        }
        return { screenName: screen.id, htmlPath, imagePath: savedImagePath, metadataPath, missing, imageFailure,
          projectId, sourceHtmlPath: screenPath, htmlSha256: assets.sha256, htmlSizeBytes: assets.sizeBytes,
          screenshot: png && { sourcePath: imagePath, sizeBytes: png.bytes.length, sha256: png.sha256, ...png.dimensions } };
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

// Shape only. Never pass a remote value through to the diagnostic callback.
function heroFileShape(entries: unknown, key: string, projectId: string) {
  let remaining = 40;
  let truncated = false;
  const typeOf = (v: unknown) => v === null ? "null" : Array.isArray(v) ? "array" : typeof v;
  function visit(value: unknown, depth: number): unknown {
    remaining--;
    const type = typeOf(value);
    if (typeof value === "string") {
      const text = value.trim();
      const urlLike = /^(?:[a-z][a-z0-9+.-]*:\/\/|\/\/|data:|blob:)/i.test(text);
      const binaryCandidate = /^data:[^,]*;base64,/i.test(text)
        || (!urlLike && text.length >= 16 && text.length % 4 !== 1 && /^[A-Za-z0-9+/_-]+={0,2}$/.test(text));
      return { type, length: value.length, urlLike, binaryCandidate };
    }
    if (!value || typeof value !== "object") return { type };
    if (depth >= 6) {
      truncated = true;
      return { type, depthLimit: true };
    }
    if (Array.isArray(value)) {
      const sample: unknown[] = value.slice(0, 3);
      const items: unknown[] = [];
      for (const item of sample) {
        if (!remaining) break;
        items.push(visit(item, depth + 1));
      }
      if (items.length < value.length) truncated = true;
      const binaryCandidate = sample.length > 0 && sample.every((n) =>
        typeof n === "number" && Number.isInteger(n) && n >= 0 && n <= 255);
      return { type, length: value.length, sampleTypes: sample.map(typeOf), binaryCandidate, items };
    }
    const fields = [];
    for (const name in value) {
      if (!Object.hasOwn(value, name)) continue;
      if (!remaining) { truncated = true; break; }
      const safe = /^[a-zA-Z_][a-zA-Z0-9_]{0,39}$/.test(name) && !name.includes(key) && !name.includes(projectId)
        && !/key|token|secret|password|credential|authorization|cookie|signature|bearer/i.test(name)
        && !/^[A-Za-z0-9_]{24,}$/.test(name);
      fields.push({ name: safe ? name : "[redacted]", shape: visit(Reflect.get(value, name), depth + 1) });
    }
    return { type, fields };
  }
  const shape = visit(entries, 0);
  return { shape, truncated };
}

// Walk JPEG segments, including stuffed bytes and restart markers in progressive scans.
// This checks structure and dimensions without decompressing untrusted pixels.
function jpegDimensions(bytes: Buffer) {
  const invalid = new StitchError("RESPONSE", { reason: "INVALID_JPEG" });
  if (bytes.length < 128 || bytes.readUInt16BE(0) !== 0xffd8) throw invalid;
  let offset = 2, width = 0, height = 0, components = 0;
  let quantization = false, huffman = false, scanned = false;
  while (offset < bytes.length) {
    if (bytes[offset++] !== 0xff) throw invalid;
    while (bytes[offset] === 0xff) offset++;
    const marker = bytes[offset++];
    if (marker === 0xd9 && scanned && offset === bytes.length) return { width, height };
    if (offset + 2 > bytes.length) throw invalid;
    const length = bytes.readUInt16BE(offset);
    const end = offset + length;
    if (length < 2 || end > bytes.length) throw invalid;
    if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
      if (width || length < 11 || bytes[offset + 2] !== 8) throw invalid;
      height = bytes.readUInt16BE(offset + 3);
      width = bytes.readUInt16BE(offset + 5);
      components = bytes[offset + 7];
      if (![1, 3, 4].includes(components) || length !== 8 + 3 * components) throw invalid;
      if (!width || !height || width > 10000 || height > 10000 || width * height > 40000000) {
        throw new StitchError("RESPONSE", { reason: "INVALID_JPEG_DIMENSIONS" });
      }
    } else if (marker === 0xdb && length >= 67) quantization = true;
    else if (marker === 0xc4 && length >= 20) huffman = true;
    else if (marker === 0xda) {
      const count = bytes[offset + 2];
      if (!quantization || !huffman || !count || count > components || length !== 6 + 2 * count) throw invalid;
      offset = end;
      while (offset < bytes.length) {
        if (bytes[offset] !== 0xff) { offset++; continue; }
        const next = bytes[offset + 1];
        if (next !== 0 && !(next >= 0xd0 && next <= 0xd7)) break;
        offset += 2;
      }
      if (offset === end) throw invalid;
      scanned = true;
      continue;
    } else if (!(marker >= 0xe0 && marker <= 0xef) && marker !== 0xfe && !(marker === 0xdd && length === 4)) {
      throw invalid;
    }
    offset = end;
  }
  throw invalid;
}

async function assetDirectory(prefix: string) {
  try {
    const root = resolve(artifactsDirectory);
    if (!(await lstat(root)).isDirectory() || await realpath(root) !== root) throw new Error();
    return await mkdtemp(join(root, prefix));
  } catch {
    throw new StitchError("SAVE", { kind: "filesystem" });
  }
}

async function saveHero(bytes: Buffer) {
  const dir = await assetDirectory("stitch-hero-");
  try {
    const name = "hero_curated_ceramic.jpg";
    await writeFile(join(dir, name), bytes, { flag: "wx", mode: 0o600 });
    return join("artifacts", basename(dir), name);
  } catch {
    throw new StitchError("SAVE", { kind: "filesystem" });
  }
}

const heroPath = "images/hero_curated_ceramic.jpg";
const configPath = "design-systems/creative-gallery/tailwind.config.js";
const galleryPaths = [
  heroPath, "images/work_brutalist_arch.jpg", "images/work_botanical_print.jpg",
  "images/work_glass_vessel.jpg", "images/work_textile_weave.jpg", "images/work_type_specimen.jpg",
  "images/work_bronze_sculpture.jpg", configPath,
];

function validateAsset(asset: { content: string; mime: unknown; size: unknown }, photo: boolean, key: string) {
  let digest;
  let dimensions;
  if (photo) {
    if (asset.mime !== "image/jpeg" || asset.content.length > 13981016) {
      throw new StitchError("RESPONSE", { reason: "JPEG_MIME_OR_SIZE" });
    }
    const bytes = Buffer.from(asset.content, "base64");
    if (!bytes.length || bytes.length > 10 * 1024 * 1024 || bytes.toString("base64") !== asset.content || bytes.includes(key)) {
      throw new StitchError("RESPONSE", { reason: "UNSUPPORTED_JPEG_CONTENT" });
    }
    if (asset.size !== String(bytes.length)) throw new StitchError("RESPONSE", { reason: "SIZE_MISMATCH" });
    dimensions = jpegDimensions(bytes);
    digest = bytes;
  } else {
    if ((asset.mime !== "text/javascript" && asset.mime !== "application/javascript")
      || !asset.content.trim() || Buffer.byteLength(asset.content) > 256 * 1024
      || /[\0\uFFFD]/.test(asset.content) || /^\s*</.test(asset.content)) {
      throw new StitchError("RESPONSE", { reason: "UNSUPPORTED_CONFIG_CONTENT" });
    }
    digest = Buffer.from(asset.content);
  }
  if (!photo && asset.size !== undefined && String(asset.size) !== String(digest.length)) {
    throw new StitchError("RESPONSE", { reason: "SIZE_MISMATCH" });
  }
  const sha256 = createHash("sha256").update(digest).digest("hex");
  return { digest, sha256, dimensions, mime: asset.mime };
}


function assetTransport(options: StitchOptions, deadline?: AbortSignal): StitchOptions {
  const request = options.fetch ?? fetch;
  return { ...options, timeoutMs: 30_000, fetch: async (url, init) => {
    if (url !== endpoint + "/v2" || init?.redirect !== "error") throw new StitchError("CONFIG");
    if (deadline?.aborted) throw new StitchError("TIMEOUT");
    const signal = deadline && init.signal ? AbortSignal.any([deadline, init.signal]) : deadline ?? init.signal;
    return request(url, { ...init, signal });
  } };
}

function assetEntry(entry: Record<string, unknown> | undefined, expected: string, key: string) {
  const content = /\.jpe?g$/i.test(expected) ? entry?.data : entry?.content;
  if (!entry || entry.path !== expected || typeof content !== "string" || content.includes(key)) {
    throw new StitchError("RESPONSE", { reason: "UNVERIFIED_FILE_ENTRY" });
  }
  return { content, mime: entry.mimeType, size: entry.contentSizeBytes };
}

export async function withScreenAssets(
  screen: { projectId: string; screenId: string; sourceHtmlPath: string; sha256: string },
  options: StitchOptions, deadline: AbortSignal,
  collect: (get: (path: string) => Promise<ReturnType<typeof validateAsset>>) => Promise<void>,
) {
  const key = apiKeyOf(options);
  const bounded = assetTransport(options, deadline);
  return withStitchSession(bounded, async session => {
    if (session.projectId !== screen.projectId) throw new StitchError("PROJECT");
    const client = await v2Client(session, bounded);
    await findV2Project(client);
    const nodes = (await canvasSnapshot(client, key)).filter(n => n.screen &&
      (n.id === screen.screenId || n.path === screen.sourceHtmlPath));
    if (nodes.length !== 1 || nodes[0].id !== screen.screenId || nodes[0].path !== screen.sourceHtmlPath) {
      throw new StitchError("RESPONSE", { reason: "SCREEN_CHANGED" });
    }
    async function file(path: string) {
      if (!projectPath(path, key)) throw new StitchError("CONFIG");
      const { fileEntries } = await client.call("file_get", { projectId: session.projectId, paths: [path] });
      return assetEntry(Array.isArray(fileEntries) && fileEntries.length === 1 ? record(fileEntries[0]) : undefined, path, key);
    }
    const html = await file(screen.sourceHtmlPath);
    if (typeof html.mime !== "string" || html.mime.split(";")[0].trim().toLowerCase() !== "text/html"
      || createHash("sha256").update(html.content).digest("hex") !== screen.sha256) {
      throw new StitchError("RESPONSE", { reason: "SCREEN_CHANGED" });
    }
    await collect(async path => {
      const jpeg = /\.jpe?g$/i.test(path);
      if (!jpeg && !/(^|\/)tailwind\.config\.js$/.test(path)) throw new StitchError("CONFIG");
      const asset = await file(path);
      const limit = jpeg ? 10 * 1024 * 1024 : 256 * 1024;
      if ((typeof asset.size === "string" && Number(asset.size) > limit)
        || (jpeg ? asset.content.length > 13981016 || Buffer.byteLength(asset.content, "base64") > limit
          : Buffer.byteLength(asset.content) > limit)) throw new StitchError("RESPONSE", { reason: "ASSET_LIMIT" });
      if (!jpeg && /(?:[?&](?:signature|token|x-goog-signature|x-amz-signature)=|data:[^,\s]*;base64,|\bBearer\s+)/i.test(asset.content)) {
        throw new StitchError("RESPONSE", { reason: "UNSAFE_CONFIG" });
      }
      return validateAsset(asset, jpeg, key);
    });
  }, "v2");
}

export async function probeGalleryAsset(
  screenId: string, htmlHash: string, target: "hero" | "tailwind" | "all",
  options: StitchOptions & { save?: boolean; onDiagnostic?: (data: Record<string, unknown>) => void } = {},
) {
  const batch = target === "all";
  if (batch ? options.save !== true : target !== "hero" && (target !== "tailwind" || options.save)) {
    throw new StitchError("CONFIG");
  }
  const paths = batch ? galleryPaths : [target === "hero" ? heroPath : configPath];
  const key = apiKeyOf(options);
  const bounded = assetTransport(options);
  return withStitchSession(bounded, async (session) => {
    const tools = await listStitchTools(session, bounded);
    const fileList = tools.some((tool) => record(tool)?.name === "file_list");
    const has = (name: string) => tools.some((tool) => record(tool)?.name === name);
    options.onDiagnostic?.({ stage: "tools/list", fileList, fileGet: has("file_get"),
      projectList: has("project_list"), canvasList: has("canvas_list"), conversation: has("conversation_send_message") });
    const client = await v2Client(session, bounded, tools);
    await findV2Project(client);
    const screens = (await canvasSnapshot(client, key)).filter((n) => n.screen && n.id === screenId);
    const source = screens[0]?.path;
    // Exactly two parent traversals from screens/<id>/<file>.html must reach project root.
    if (screens.length !== 1 || !source || !/^screens\/[\w.-]+\/[\w.-]+\.html$/.test(source)
      || paths.some((path) => !projectPath(path, key))) throw new StitchError("RESPONSE", { reason: "UNVERIFIED_PROJECT_PATH" });

    async function get(expected: string) {
      const result = await client.call("file_get", { projectId: session.projectId, paths: [expected] });
      const entries = result.fileEntries;
      const entry = Array.isArray(entries) && entries.length === 1 ? record(entries[0]) : undefined;
      options.onDiagnostic?.({ stage: expected === source ? "screen" : target, entries: Array.isArray(entries) ? entries.length : -1,
        matchingPath: entry?.path === expected, stringContent: typeof entry?.content === "string",
        encodingDeclared: entry?.encoding !== undefined, hasBlob: entry?.blob !== undefined,
        ...(target === "hero" && expected === heroPath ? { fileEntries: heroFileShape(entries, key, session.projectId) } : {}) });
      return assetEntry(entry, expected, key);
    }
    const html = await get(source);
    if (html.mime !== "text/html" || createHash("sha256").update(html.content).digest("hex") !== htmlHash
      || paths.some((path) => !html.content.includes('src="../../' + path + '"'))) throw new StitchError("RESPONSE", { reason: "SCREEN_CHANGED" });
    if (!batch) {
      const path = paths[0];
      const { digest, sha256, dimensions } = validateAsset(await get(path), target === "hero", key);
      const saved = target === "hero" && options.save === true ? { savedPath: await saveHero(digest) } : {};
      return { target, fileList, path, bytes: digest.length, sha256, ...dimensions, ...saved };
    }

    const dir = await assetDirectory("stitch-gallery-");
    let totalBytes = 0;
    let stopReason: string | undefined;
    const assets = [];
    for (const path of paths) {
      const source = { path, reference: "../../" + path, usageTerms: "unverified" };
      if (!stopReason) {
        try {
          const { digest, sha256, dimensions, mime } = validateAsset(await get(path), path !== configPath, key);
          if (totalBytes + digest.length > 50 * 1024 * 1024) {
            throw new StitchError("RESPONSE", { reason: "TOTAL_SIZE_LIMIT" });
          }
          const localPath = basename(path);
          await writeFile(join(dir, localPath), digest, { flag: "wx", mode: 0o600 })
            .catch(() => { throw new StitchError("SAVE"); });
          totalBytes += digest.length;
          assets.push({ ...source, status: "saved", localPath, mime, bytes: digest.length, sha256, dimensions: dimensions ?? null });
          continue;
        } catch (error) {
          const code = error instanceof StitchError ? error.code : "REQUEST";
          const reason = error instanceof StitchError ? error.details.reason ?? code : code;
          assets.push({ ...source, status: "failed", code, reason });
          if (["AUTH", "QUOTA", "SESSION", "TIMEOUT", "SAVE"].includes(code)
            || reason.endsWith("_LIMIT")) stopReason = reason;
          continue;
        }
      }
      assets.push({ ...source, status: "skipped", reason: stopReason });
    }
    const missing = assets.filter((asset) => asset.status !== "saved");
    const status = !missing.length ? "complete" : missing.length === paths.length ? "failed" : "partial";
    const manifest = { status, htmlHash, totalBytes, assets };
    const manifestName = "asset-manifest.json";
    const run = basename(dir);
    try {
      await writeFile(join(dir, manifestName), JSON.stringify(manifest, null, 2) + "\n", { flag: "wx", mode: 0o600 });
    } catch {
      throw new StitchError("SAVE", { run, reason: "MANIFEST_SAVE_FAILED" });
    }
    return { status, manifestPath: join("artifacts", run, manifestName), totalBytes, saved: paths.length - missing.length, missing };
  }, "v2");
}
