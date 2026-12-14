import { dirname } from "node:path";
import {
  fetchStitchV2Screen, generateStitchDesign, resumeStitchV2, StitchError,
} from "../providers/stitch.js";
import { DesignBundle, PhaseError } from "./schema.js";

type Options = Parameters<typeof fetchStitchV2Screen>[1];
type Selection = { mode: "reuse"; screenId: string } | (
  { dedicatedProject: true; confirmScreen: (candidate: string) => Promise<string | undefined> }
  & ({ mode: "generate"; prompt: string } | { mode: "resume"; run: string })
);

type ScreenResult =
  | { status: "complete" | "partial"; directory: string; bundle: DesignBundle }
  | { status: "failed" | "pending"; error: PhaseError; run?: string };

// The canvas delta does not prove attribution. Even a single new node
// requires the operator to return its exact ID, including on read-only resume.
export async function acquireScreen(
  input: Selection & { projectId: string }, options: Options = {},
): Promise<ScreenResult> {
  const env = options.env ?? process.env;
  if (!/^\d{1,32}$/.test(input.projectId) || (env.STITCH_PROJECT_ID && env.STITCH_PROJECT_ID.trim() !== input.projectId)) {
    return { status: "failed", error: { phase: "fetching", code: "PROJECT" } };
  }
  const settings = { ...options, env: { STITCH_API_KEY: env.STITCH_API_KEY, STITCH_PROJECT_ID: input.projectId,
    STITCH_GENERATION_TIMEOUT_MS: env.STITCH_GENERATION_TIMEOUT_MS } };
  try {
    let result;
    if (input.mode === "reuse") {
      if (!input.screenId) throw new StitchError("CONFIG");
      result = await fetchStitchV2Screen(input.screenId, settings);
    } else {
      if (input.dedicatedProject !== true || typeof input.confirmScreen !== "function") throw new StitchError("CONFIG");
      settings.confirmGeneratedScreen = input.confirmScreen;
      if (input.mode === "resume" && input.run) result = await resumeStitchV2(input.run, settings);
      else if (input.mode === "generate" && input.prompt?.trim()) result = await generateStitchDesign(input.prompt, settings);
      else throw new StitchError("CONFIG");
    }
    const terms = { localUse: "unknown", redistribution: "unknown" };
    const reason = result.imageFailure?.reason;
    const missing = reason === "IMAGE_NOT_ADVERTISED" ? { status: "unavailable", reason: "NOT_ADVERTISED" }
      : reason === "IMAGE_PATH_MISMATCH" ? { status: "blocked", reason: "INVALID" }
      : { status: "failed", reason: result.imageFailure?.kind === "invalid-response" ? "INVALID" : "REQUEST" };
    const bundle = DesignBundle.safeParse({
      schemaVersion: 1, provider: "stitch", projectId: result.projectId, screenId: result.screenName,
      sourceHtmlPath: result.sourceHtmlPath, htmlPath: "screen.html", constraints: [],
      screenshotPath: result.screenshot ? "screen.png" : undefined,
      assets: [
        { id: "html", kind: "html", required: true, usage: "design", terms, status: "downloaded",
          sourcePath: result.sourceHtmlPath, localPath: "screen.html", mimeType: "text/html",
          sha256: result.htmlSha256, sizeBytes: result.htmlSizeBytes },
        { id: "screenshot", kind: "screenshot", required: false, usage: "reference", terms,
          ...(result.screenshot ? { ...result.screenshot, localPath: "screen.png", mimeType: "image/png",
            status: "downloaded" } : missing) },
      ],
    });
    if (!bundle.success) throw new StitchError("RESPONSE");
    return { status: result.screenshot ? "complete" : "partial", directory: dirname(result.htmlPath), bundle: bundle.data };
  } catch (error) {
    if (!(error instanceof StitchError)) throw error;
    const reason = error.details.reason;
    const code = reason === "AMBIGUOUS_NEW_SCREENS" ? "AMBIGUOUS"
      : reason === "SCREEN_CONFIRMATION_REQUIRED" ? "CONFIRMATION_REQUIRED"
      : error.code === "SESSION" || error.code === "QUOTA" ? "REQUEST" : error.code;
    const sizeLimit = error.code === "RESPONSE" && reason?.endsWith("_LIMIT");
    return { status: code === "PENDING" ? "pending" : "failed",
      error: PhaseError.parse({ phase: "fetching", code, ...(sizeLimit && { reason: "LIMIT" }) }), run: error.details.run };
  }
}
