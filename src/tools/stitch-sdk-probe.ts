import { describeStitchProject, describeStitchTools, remoteError } from "../providers/stitch.js";
import { loadStitchSdk, StitchSdkLocalError } from "./stitch-sdk-loader.js";

const baseUrl = "https://stitch.googleapis.com/mcp";

// Keep the optional SDK probe read-only even if its transport tries to reconnect.
export function stitchProbeFetch(
  endpoint: string,
  apiKey: string,
  projectName: string,
  fetchOnce: typeof fetch,
): typeof fetch {
  const sent = new Set<string>();
  return async (input, init) => {
    const request = new Request(input, init);
    if (request.url !== endpoint || request.headers.get("x-goog-api-key") !== apiKey
      || request.headers.has("authorization")) {
      throw new Error("SDK probe rejected an unexpected endpoint or authentication header.");
    }

    let operation = request.method;
    if (request.method === "POST") {
      const rpc = await request.clone().json();
      if (rpc?.jsonrpc !== "2.0") throw new Error("SDK probe requires a JSON-RPC message.");
      switch (rpc.method) {
        case "initialize":
        case "notifications/initialized":
          operation = rpc.method;
          break;
        case "tools/list":
          operation = JSON.stringify(["tools/list", rpc.params?.cursor]);
          break;
        case "tools/call":
          if (rpc.params?.name !== "get_project" || rpc.params.arguments?.name !== projectName) {
            throw new Error("SDK probe allows only get_project for the configured project.");
          }
          operation = "get_project";
          break;
        default:
          throw new Error("SDK probe rejected an unexpected JSON-RPC method.");
      }
    } else if (request.method !== "GET" && request.method !== "DELETE") {
      throw new Error("SDK probe rejected an unexpected HTTP method.");
    }
    if (sent.has(operation)) throw new Error("SDK probe blocked a duplicate request.");
    sent.add(operation);
    return fetchOnce(request, { redirect: "error" });
  };
}

async function main() {
  const [mode, extra] = process.argv.slice(2);
  if (mode === "--help" && extra === undefined) {
    console.log("Usage: node dist/tools/stitch-sdk-probe.js [--check-sdk | --v1 | --v2]");
    return;
  }
  if (extra !== undefined || (mode !== undefined && mode !== "--check-sdk" && mode !== "--v1" && mode !== "--v2")) {
    console.error("Use --help, --check-sdk, --v1 or --v2, or omit the flag to compare /mcp.");
    process.exitCode = 1;
    return;
  }
  const apiKey = process.env.STITCH_API_KEY?.trim();
  const projectId = process.env.STITCH_PROJECT_ID?.trim();
  const credentials = apiKey && projectId && /^\d+$/.test(projectId)
    ? { apiKey, projectName: `projects/${projectId}` }
    : undefined;
  if (mode !== "--check-sdk" && !credentials) {
    console.error("Set STITCH_API_KEY and the numeric STITCH_PROJECT_ID.");
    process.exitCode = 1;
    return;
  }

  const endpoint = mode === "--v1" || mode === "--v2" ? `${baseUrl}/${mode.slice(2)}` : baseUrl;
  const originalFetch = globalThis.fetch;
  const reportError = console.error;
  const originalWarn = console.warn;
  globalThis.fetch = mode !== "--check-sdk" && credentials
    ? stitchProbeFetch(endpoint, credentials.apiKey, credentials.projectName, originalFetch)
    : async () => { throw new Error("SDK loading does not allow network access."); };
  // SDK 0.3.5 writes raw transport errors to stderr. Report only our sanitized diagnostics.
  console.error = () => undefined;
  console.warn = () => undefined;
  delete process.env.STITCH_DEBUG;
  let stage = "sdk-init";
  try {
    const StitchToolClient = await loadStitchSdk();
    if (mode === "--check-sdk" || !credentials) {
      console.log(JSON.stringify({ stage: "sdk-exports", status: "verified", client: "StitchToolClient" }));
      return;
    }
    const { apiKey, projectName } = credentials;
    let client: InstanceType<typeof StitchToolClient>;
    try {
      client = new StitchToolClient({ apiKey, baseUrl: endpoint, timeout: 300_000, retry: false });
    } catch (error) {
      throw new StitchSdkLocalError("sdk-init", "SDK_CLIENT_INITIALIZATION_FAILED", error);
    }
    try {
      stage = "tools-list";
      const listToolsRaw = client.listToolsRaw;
      const raw = typeof listToolsRaw === "function";
      const { tools } = raw ? await listToolsRaw.call(client) : await client.listTools();
      if (!Array.isArray(tools)) throw new Error("SDK did not return a tool array.");
      const described = describeStitchTools(tools);
      console.log(JSON.stringify({ endpoint, schemaSource: raw ? "sdk-raw" : "sdk-list", tools: described }, null, 2));
      if (described.some((tool) => tool.name === "get_project" && tool.available)) {
        stage = "project-fetch";
        const project: unknown = await client.callTool("get_project", { name: projectName });
        if (!project || typeof project !== "object" || !("name" in project) || project.name !== projectName) {
          throw new Error("Unexpected project resource.");
        }
        console.log(JSON.stringify(describeStitchProject(project)));
      }
    } finally {
      await Promise.resolve(client.close()).catch(() => undefined);
    }
  } catch (error) {
    if (error instanceof StitchSdkLocalError) {
      reportError(JSON.stringify({
        stage: error.stage, kind: "local", reason: error.message, nodeCode: error.nodeCode,
      }));
    } else {
      // SDK error messages may include raw tool response text.
      const failure = remoteError(error);
      reportError(JSON.stringify({ stage, code: failure.code, ...failure.details }));
    }
    process.exitCode = 1;
  } finally {
    globalThis.fetch = originalFetch;
    console.error = reportError;
    console.warn = originalWarn;
  }
}

if (import.meta.main) await main();
