import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";
import packageInfo from "../package.json" with { type: "json" };

const cliPath = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const processTimeoutMs = 12_000;
const testTimeoutMs = 15_000;

test("prints help with the command name and version option", () => {
  const output = execFileSync(process.execPath, [cliPath, "--help"], {
    cwd: tmpdir(),
    encoding: "utf8",
    timeout: processTimeoutMs,
  });
  expect(output).toContain("Usage: ai-design-harness");
  expect(output).toContain("--version");
}, testTimeoutMs);

test("prints the package version from outside the project directory", () => {
  const output = execFileSync(process.execPath, [cliPath, "--version"], {
    cwd: tmpdir(),
    encoding: "utf8",
    timeout: processTimeoutMs,
  });
  expect(output.trim()).toBe(packageInfo.version);
}, testTimeoutMs);
