import {
  checkStitchProject, fetchStitchV2Screen, generateStitchDesign, inspectStitchTools, inspectStitchV2Canvas, inspectStitchV2File,
  inspectStitchV2Schemas, listStitchV2Screens, resumeStitchV2, StitchError,
} from "../providers/stitch.js";

const prompt = "Design a modern project showcase gallery for a university developer community. Include project cards, technology tags, search, and category filters. Use refined typography, generous spacing, and a distinctive visual identity.";

const [mode, run, extra] = process.argv.slice(2);
const valid = mode === "--resume" || mode === "--fetch-screen" || mode === "--inspect-file" ? !!run && extra === undefined
  : run === undefined && ["--check", "--list-tools", "--list-tools-v2", "--inspect-canvas", "--list-screens", "--confirm-free"].some((flag) => flag === mode);
if (!valid) {
  console.error("Use --check, --list-tools, --list-tools-v2, --inspect-canvas, --list-screens, --inspect-file <id>, --fetch-screen <id>, --confirm-free, or --resume <run>.");
  process.exitCode = 1;
} else {
  try {
    const options = {
      onProgress: (event: { stage: string; status: string; elapsedMs?: number }) => {
        console.error(JSON.stringify(event));
      },
    };
    if (mode === "--check") {
      const project = await checkStitchProject(options);
      console.log("Stitch project read access verified.");
      console.log(JSON.stringify(project));
    } else if (mode === "--list-tools") {
      console.log(JSON.stringify(await inspectStitchTools(options), null, 2));
    } else if (mode === "--list-tools-v2") {
      console.log(JSON.stringify(await inspectStitchV2Schemas(options), null, 2));
    } else if (mode === "--inspect-canvas") {
      console.log(JSON.stringify(await inspectStitchV2Canvas(options), null, 2));
    } else if (mode === "--list-screens") {
      console.log(JSON.stringify(await listStitchV2Screens(options), null, 2));
    } else if (mode === "--inspect-file" && run) {
      console.log(JSON.stringify(await inspectStitchV2File(run, options), null, 2));
    } else {
      const result = mode === "--fetch-screen" && run ? await fetchStitchV2Screen(run, options)
        : mode === "--resume" && run ? await resumeStitchV2(run, options)
        : mode === "--confirm-free" ? await generateStitchDesign(prompt, options)
        : (() => { throw new Error("Invalid mode"); })();
      console.log(JSON.stringify({ status: result.missing.length ? "partial" : "complete", ...result }));
      if (result.missing.length) process.exitCode = 2;
    }
  } catch (error) {
    console.error(JSON.stringify(error instanceof StitchError
      ? { status: "failed", code: error.code, message: error.message, ...error.details }
      : { status: "failed", message: "Stitch command failed." }));
    process.exitCode = 1;
  }
}
