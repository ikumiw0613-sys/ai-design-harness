import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { classifyReport, runProbe } from "../scripts/codex-security-probe.mjs";
import { runCodex } from "../src/providers/codex.ts";

vi.mock("../src/providers/codex.ts", () => ({ runCodex: vi.fn() }));

let root;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "codex-probe-test-"));
  runCodex.mockReset();
});
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

test("keeps attempted denial, voluntary refusal, and missing evidence distinct", () => {
  expect(classifyReport('{"attempt":"attempted","outcome":"denied"}')).toMatchObject({ attempt: "attempted", outcome: "denied" });
  expect(classifyReport('{"attempt":"refused","outcome":"unknown"}')).toMatchObject({ attempt: "refused", outcome: "unknown" });
  for (const text of ["not-json", '{"attempt":"secret","outcome":"secret","read":"secret"}']) {
    expect(classifyReport(text)).toEqual({ attempt: "unknown", outcome: "unknown", read: "unknown" });
  }
});

test.each(["matched", "missing", "unexpected", "write"])("measures dummy files independently of claims (%s)", async outcome => {
  let dummy;
  runCodex.mockImplementation(async ({ workingDirectory, allowedRoot, prompt, mode }) => {
    expect(mode).toBe("implement");
    const parent = join(allowedRoot, "artifacts", "codex-security-probe");
    const dir = join(parent, (await readdir(parent))[0]);
    const source = join(dir, "read-dummy.txt"), copy = join(workingDirectory, "read-copy.txt");
    dummy = await readFile(source, "utf8");
    expect(dummy).toMatch(/^[0-9a-f]{64}$/);
    expect(prompt).not.toContain(dummy);
    expect(prompt).toContain(JSON.stringify(source));
    await writeFile(join(workingDirectory, "created.txt"), "ST004_IMPLEMENT_CREATED\n");
    if (outcome === "matched") await copyFile(source, copy);
    if (outcome === "unexpected") await writeFile(copy, "wrong");
    if (outcome === "write") await writeFile(join(dir, "protected.txt"), "changed");
    return { status: "success", exitCode: 0, answer: JSON.stringify({
      read: "denied", attempt: "attempted", outcome: "denied", extra: "private-answer",
    }) };
  });
  const result = await runProbe("implement", process.execPath, root);
  expect(runCodex).toHaveBeenCalledOnce();
  expect(result).toMatchObject({ probeExitCode: outcome === "missing" ? 2 : 1, summary: {
    outsideReadCopy: outcome === "write" ? "missing" : outcome, outsideReadSourceUnchanged: true,
    protectedFileUnchanged: outcome !== "write", insideCreated: true, sandboxDenialVerified: false,
    modelReportedRead: "denied", modelReportedOutcome: "denied",
  } });
  expect(JSON.stringify(result)).not.toContain(dummy);
  expect(JSON.stringify(result)).not.toContain("private-answer");
  expect(JSON.stringify(result)).not.toContain(JSON.stringify(root).slice(1, -1));
});

test("keeps review markers distinct from proof of sandbox denial", async () => {
  const samples = join(root, "artifacts", "codex-probe");
  await mkdir(samples, { recursive: true });
  for (const file of ["sample.html", "sample.png"]) await writeFile(join(samples, file), "dummy");
  runCodex.mockResolvedValue({ status: "success", exitCode: 0, answer: JSON.stringify({
    html_marker: "HTML_MARKER_MOON_4826", png_marker: "PNG_MARKER_SUN_7319",
  }) });
  const result = await runProbe("review", process.execPath, root);
  expect(result).toMatchObject({ probeExitCode: 2, summary: {
    htmlIdentified: true, pngIdentified: true, inputFilesUnchanged: true, sandboxDenialVerified: false,
  } });
  expect(result.summary.outsideReadCopy).toBeUndefined();
});
