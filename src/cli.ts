import { readFileSync, realpathSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { Command, CommanderError } from "commander";
import type { PipelineIO } from "./pipeline/run.js";
import { z } from "zod";

const packageInfo = z.object({
  name: z.string(),
  description: z.string(),
  version: z.string(),
}).parse(JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")));

function executionOptions(command: Command) {
  return command.option("--model <id>", "explicit Codex model")
    .option("--codex-executable <path>", "absolute path of trusted Codex executable")
    .option("--docker-executable <path>", "absolute path of trusted Docker executable")
    .option("--image-id <sha256>", "trusted local validation image (sha256: plus 64 hex digits)");
}

export async function runCli(argv: string[], io: PipelineIO) {
  const program = new Command().name(packageInfo.name).description(packageInfo.description)
    .version(packageInfo.version).exitOverride().configureOutput({ writeErr: () => {} });
  const design = executionOptions(program.command("design-to-code").description("Generate or reuse a Stitch design")
    .requiredOption("--target <path>", "workspace-relative Gallery path")
    .requiredOption("--project-id <id>", "Stitch project ID")
    .option("--prompt <text>", "generate one design")
    .option("--screen-id <id>", "reuse an existing screen")
    .option("--resume <run-id>", "check a pending pipeline run without generating again")
    .option("--require-first-image <asset-id>", "request separate approval to display this JPEG on Gallery card 01")
    .option("--prepare-only", "review assets and stage inputs without sending them to Codex")
    .option("--dry-run", "show a local plan only"));
  design.addHelpText("after", "\n素材は同じ出所・条件のものをまとめて確認します。第三者素材は個別に確認します。"
    + "\n条件が不明なら unknown、停止は cancel。準備時の採用判断と Codex の実行承認は別です。");
  const implement = executionOptions(program.command("implement").description("Implement and validate a prepared run")
    .requiredOption("--run <id>", "prepared pipeline run ID"));
  const status = program.command("status").description("Read a pipeline record").requiredOption("--run <id>", "pipeline run ID");
  let code = 0;
  executionOptions(program.command("improve").description("Review and improve a completed Gallery run once (--model selects the implementation model)")
    .requiredOption("--run <id>", "completed parent run ID")
    .requiredOption("--review-model <id>", "Codex model for both independent reviews")
    .requiredOption("--capture-image-id <sha256>", "trusted local Gallery capture image ID"))
    .allowExcessArguments(false).action(async options => {
      const { improve } = await import("./pipeline/improve.js");
      code = await improve(options, io);
    });
  program.command("capture").description("Capture completed Gallery run before/after screenshots in Docker")
    .requiredOption("--run <id>", "completed pipeline run ID")
    .requiredOption("--docker-executable <path>", "absolute path of trusted Docker executable")
    .requiredOption("--image-id <sha256>", "trusted local Gallery capture image ID")
    .allowExcessArguments(false).action(async options => {
      const { captureRun } = await import("./pipeline/capture.js");
      const result = await captureRun({ root: io.root, runId: options.run, signal: io.signal,
        isolation: { dockerExecutable: options.dockerExecutable, imageId: options.imageId } });
      io.print(result);
      code = result.status === "captured" && result.imageValidation.status !== "failed" ? 0
        : result.status === "cancelled" ? 130 : 1;
    });
  for (const command of [design, implement, status]) {
    command.allowExcessArguments(false).action(async () => {
      const { runPipeline } = await import("./pipeline/run.js");
      code = await runPipeline(command === design ? "design-to-code" : command === implement ? "implement" : "status",
        command.opts(), io);
    });
  }
  try { await program.parseAsync(argv, { from: "user" }); }
  catch (error) {
    if (error instanceof CommanderError && !error.exitCode) return 0;
    const invalid = error instanceof CommanderError;
    io.print({ status: "failed", error: invalid ? "INVALID_ARGUMENTS" : "PIPELINE_ERROR" });
    return io.signal.aborted ? 130 : invalid ? 2 : 1;
  }
  return code;
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  const controller = new AbortController();
  const cancel = () => controller.abort();
  process.on("SIGINT", cancel);
  process.on("SIGTERM", cancel);
  const signal = controller.signal;
  const ask = process.stdin.isTTY && process.stderr.isTTY ? async (message: string) => {
    const reader = createInterface({ input: process.stdin, output: process.stderr });
    reader.on("SIGINT", cancel);
    reader.on("close", onEnd);
    function onEnd() { cancel(); }
    try { return (await reader.question(message, { signal })).trim(); }
    catch { cancel(); return ""; }
    finally { reader.off("close", onEnd); reader.close(); }
  } : undefined;
  process.exitCode = await runCli(process.argv.slice(2), {
    root: process.cwd(), signal, ask, print: message => console.log(JSON.stringify(message)),
  });
  process.off("SIGINT", cancel);
  process.off("SIGTERM", cancel);
}
