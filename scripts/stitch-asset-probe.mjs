import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { probeGalleryAsset, StitchError } from "../src/providers/stitch.ts";

const [target, flag] = process.argv.slice(2);
const save = (target === "hero" || target === "all") && flag === "--save";
try {
  if (process.argv.length !== (save ? 4 : 3) || !["hero", "tailwind", "all"].includes(target)
    || (target === "all" && !save)) throw new Error();
  const base = new URL("../artifacts/stitch-v2-Tuisv9/", import.meta.url);
  const metadata = JSON.parse(await readFile(new URL("metadata.json", base), "utf8"));
  const hash = createHash("sha256").update(await readFile(new URL("screen.html", base))).digest("hex");
  if (hash !== "6b9de189c5ad7581d0734f12ac841cba21eecf3facdef3c0940b5e98204123f3"
    || metadata.provider !== "stitch" || metadata.mcpVersion !== "v2"
    || metadata.projectId !== process.env.STITCH_PROJECT_ID || !/^node-[a-f0-9]{64}$/.test(metadata.screenId)) {
    throw new Error();
  }
  const result = await probeGalleryAsset(metadata.screenId, hash, target, {
    save,
    onDiagnostic: (data) => {
      const line = JSON.stringify(data);
      console.error(Buffer.byteLength(line) <= 8192 ? line : '{"stage":"hero","truncated":true}');
    },
  });
  if (target === "all") {
    console.log(JSON.stringify(result));
    process.exitCode = result.status === "complete" ? 0 : result.status === "partial" ? 2 : 1;
  } else {
    console.log(JSON.stringify({ status: result.savedPath ? "saved" : "verified-in-memory", ...result }));
  }
} catch (error) {
  console.error(JSON.stringify(error instanceof StitchError
    ? { status: "failed", code: error.code, reason: error.details.reason, tool: error.details.tool,
      httpStatus: error.details.httpStatus, rpcCode: error.details.rpcCode, run: error.details.run }
    : { status: "failed", code: "CHECK_INPUTS" }));
  process.exitCode = 1;
}
