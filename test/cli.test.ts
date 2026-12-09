import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";
import packageInfo from "../package.json" with { type: "json" };

const cliPath = fileURLToPath(new URL("../src/cli.ts", import.meta.url));

test("prints help with the command name and version option", () => {
  const output = execFileSync(process.execPath, [cliPath, "--help"], {
    cwd: tmpdir(),
    encoding: "utf8",
  });
  expect(output).toContain("Usage: ai-design-harness");
  expect(output).toContain("--version");
});

test("prints the package version from outside the project directory", () => {
  const output = execFileSync(process.execPath, [cliPath, "--version"], {
    cwd: tmpdir(),
    encoding: "utf8",
  });
  expect(output.trim()).toBe(packageInfo.version);
});
