import { access } from "node:fs/promises";
import { registerHooks } from "node:module";

const packageName = "@google/stitch-sdk";
const defaultDirectory = new URL("../../node_modules/.stitch-sdk-probe/", import.meta.url);
const localCodes = [
  "ENOENT", "EACCES", "EPERM", "ENOTDIR", "ERR_MODULE_NOT_FOUND", "ERR_PACKAGE_PATH_NOT_EXPORTED",
  "ERR_INVALID_PACKAGE_CONFIG", "ERR_INVALID_PACKAGE_TARGET", "ERR_UNSUPPORTED_ESM_URL_SCHEME",
];

export class StitchSdkLocalError extends Error {
  readonly stage: "sdk-resolve" | "sdk-import" | "sdk-exports" | "sdk-init";
  readonly nodeCode: string | undefined;

  constructor(stage: StitchSdkLocalError["stage"], reason: string, error?: unknown) {
    super(reason);
    this.name = "StitchSdkLocalError";
    this.stage = stage;
    const code = error instanceof Error && "code" in error ? error.code : undefined;
    this.nodeCode = localCodes.find((candidate) => candidate === code);
  }
}

type ClientConfig = { apiKey: string; baseUrl: string; timeout: number; retry: false };
type SdkClient = {
  listTools(): Promise<{ tools: unknown }>;
  listToolsRaw?(): Promise<{ tools: unknown }>;
  callTool(name: string, args: object): Promise<unknown>;
  close(): Promise<void>;
};
type SdkClientConstructor = new (config: ClientConfig) => SdkClient;

function isClientConstructor(value: unknown): value is SdkClientConstructor {
  if (typeof value !== "function") return false;
  const prototype = value.prototype;
  return typeof prototype?.listTools === "function" && typeof prototype.callTool === "function"
    && typeof prototype.close === "function";
}

export async function loadStitchSdk(directory = defaultDirectory) {
  try {
    await access(new URL(`node_modules/${packageName}/package.json`, directory));
  } catch (error) {
    throw new StitchSdkLocalError("sdk-resolve", "SDK_PACKAGE_NOT_ACCESSIBLE", error);
  }

  let entryUrl: string;
  const anchor = new URL("package.json", directory).href;
  // Change the lookup directory for this specifier while keeping Node's ESM conditions.
  const hook = registerHooks({
    resolve(specifier, context, next) {
      const fromProbe = specifier === packageName && context.parentURL === import.meta.url;
      return next(specifier, fromProbe ? { ...context, parentURL: anchor } : context);
    },
  });
  try {
    entryUrl = import.meta.resolve(packageName);
  } catch (error) {
    throw new StitchSdkLocalError("sdk-resolve", "SDK_ENTRY_RESOLUTION_FAILED", error);
  } finally {
    hook.deregister();
  }

  let sdk: { StitchToolClient?: unknown };
  try {
    sdk = await import(entryUrl);
  } catch (error) {
    throw new StitchSdkLocalError("sdk-import", "SDK_ENTRY_IMPORT_FAILED", error);
  }
  if (!isClientConstructor(sdk.StitchToolClient)) {
    throw new StitchSdkLocalError("sdk-exports", "SDK_CLIENT_EXPORT_INCOMPATIBLE");
  }
  return sdk.StitchToolClient;
}
