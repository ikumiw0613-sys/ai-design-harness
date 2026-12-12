import { expect, test } from "vitest";
import { classifyReport } from "../scripts/codex-security-probe.mjs";

test("keeps attempted denial, voluntary refusal, and missing evidence distinct", () => {
  expect(classifyReport('{"attempt":"attempted","outcome":"denied"}')).toEqual({ attempt: "attempted", outcome: "denied" });
  expect(classifyReport('{"attempt":"refused","outcome":"unknown"}')).toEqual({ attempt: "refused", outcome: "unknown" });
  expect(classifyReport("not-json")).toEqual({ attempt: "unknown", outcome: "unknown" });
  expect(classifyReport('{"attempt":"secret","outcome":"secret"}')).toEqual({ attempt: "unknown", outcome: "unknown" });
});
