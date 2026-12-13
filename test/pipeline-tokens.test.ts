import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { DesignTokens } from "../src/pipeline/schema.js";
import { extractDesignTokens } from "../src/pipeline/tokens.js";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(process.cwd(), ".tokens-test-"));
  mkdirSync(join(dir, "assets"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function setup(text?: string, override: Record<string, unknown> = {}) {
  const common = { required: true, status: "downloaded", usage: "design",
    terms: { localUse: "unknown", redistribution: "unknown" } };
  const file = join(dir, "assets", "asset-2.js");
  const config = text === undefined ? [] : [{ ...common, kind: "design-config", id: "asset-2",
    sourcePath: "theme/tailwind.config.js", localPath: "assets/asset-2.js", mimeType: "text/javascript",
    sizeBytes: Buffer.byteLength(text), sha256: createHash("sha256").update(text).digest("hex"), ...override }];
  if (text !== undefined) writeFileSync(file, text);
  const sourceHtmlPath = "screens/gallery/index.html";
  const manifest = { schemaVersion: 1, provider: "stitch", screenId: "demo", projectId: "123",
    sourceHtmlPath, htmlPath: "screen.html", constraints: [], assets: [
      { ...common, id: "html", kind: "html", sourcePath: sourceHtmlPath, localPath: "screen.html",
        mimeType: "text/html", sha256: "a".repeat(64), sizeBytes: 100 }, ...config,
    ] };
  writeFileSync(join(dir, "asset-manifest.json"), JSON.stringify(manifest));
  return file;
}

it("retains literal layers, provenance, nested collisions and the unchanged source", async () => {
  const text = `module.exports = {theme:{
    colors:{brand:{500:"#abc",DEFAULT:"#123"}},fontFamily:{sans:["Noto Sans","sans-serif"]},
    screens:{"2xl":"1536px", md:{min:"48rem"}}, extend:{
      colors:{brand:{500:"#def"}}, fontSize:{hero:["3rem",{lineHeight:1.2}]},
      spacing:{4:"1rem"},borderRadius:{pill:"999px"},boxShadow:{card:"0 1px 4px #111"},
      transitionDuration:{quick:"150ms"},transitionDelay:{slow:"400ms"},transitionTimingFunction:{ui:"ease-in"}
    }
  }}`;
  const file = setup(text);
  const result = await extractDesignTokens(dir);
  expect(result.status).toBe("complete");
  expect(result.source?.sha256).toBe(createHash("sha256").update(text).digest("hex"));
  expect(result.source?.sourcePath).toBe("theme/tailwind.config.js");
  expect(result.overrides).toEqual([["colors", "brand", "500"]]);
  expect(result.tokens.theme).toEqual({ colors: { brand: { 500: "#abc", DEFAULT: "#123" } },
    fontFamily: { sans: ["Noto Sans", "sans-serif"] }, screens: { "2xl": "1536px", md: { min: "48rem" } } });
  expect(result.tokens.extend).toEqual({ colors: { brand: { 500: "#def" } }, fontSize: { hero: ["3rem", { lineHeight: 1.2 }] },
    spacing: { 4: "1rem" }, borderRadius: { pill: "999px" }, boxShadow: { card: "0 1px 4px #111" },
    transitionDuration: { quick: "150ms" }, transitionDelay: { slow: "400ms" }, transitionTimingFunction: { ui: "ease-in" } });
  expect(readFileSync(file, "utf8")).toBe(text);
  const stored = readFileSync(join(dir, "tokens.json"), "utf8");
  expect(DesignTokens.parse(JSON.parse(stored))).toEqual(result);
  await expect(extractDesignTokens(dir)).rejects.toMatchObject({ code: "EEXIST" });
  expect(readFileSync(join(dir, "tokens.json"), "utf8")).toBe(stored);
});

it("handles the Ver.4 wrapper conservatively without interpreting statements", async () => {
  setup("globalThis.tailwind = globalThis.tailwind || {}; globalThis.tailwind.config = " +
    "{darkMode:'class',theme:{extend:{colors:{primary:'#fff'}}}}; if(typeof module !== 'undefined') module.exports=globalThis.tailwind.config;");
  const result = await extractDesignTokens(dir);
  expect(result.status).toBe("partial");
  expect(result.tokens.extend.colors).toEqual({ primary: "#fff" });
  expect(result.skipped).toHaveLength(3);
});

it("does not import, require, call, access getters or evaluate computed properties", async () => {
  const marker = join(dir, "executed");
  writeFileSync(join(dir, "assets", "external.cjs"),
    "require('node:fs').writeFileSync(" + JSON.stringify(marker) + ",'executed')");
  setup("import './external.cjs'; const invoke = () => require('./external.cjs'); invoke();" +
    "export default {theme:{colors:{safe:'#fff', a:invoke(), b:require('./external.cjs'), " +
    "get c(){return invoke()}, [invoke()]:1, d:process.env.SECRET},fontSize:{a:['1rem',invoke()]}}}");
  const result = await extractDesignTokens(dir);
  expect(existsSync(marker)).toBe(false);
  expect(result.status).toBe("partial");
  expect(result.tokens.theme).toEqual({ colors: { safe: "#fff" } });
  expect(result.skipped).toContainEqual({ path: ["theme", "fontSize", "a", "1"], reason: "DYNAMIC" });
  expect(JSON.stringify(result)).not.toMatch(/external|SECRET|invoke/);
});

it.each(["__proto__", "prototype", "constructor"])("rejects dangerous key %s", async key => {
  setup("tailwind.config={theme:{colors:{'" + key + "':{polluted:1}}}}");
  expect(await extractDesignTokens(dir)).toMatchObject({ status: "failed", warnings: ["UNSAFE_KEY"] });
  expect(Object.hasOwn(Object.prototype, "polluted")).toBe(false);
});

it.each([
  [undefined, "NOT_PROVIDED"],
  ["module.exports = { theme: ;", "SYNTAX"],
  ["module.exports = dynamic()", "NO_TOKENS"],
  [" ".repeat(262145), "SIZE_LIMIT"],
  ["module.exports={theme:{spacing:{x:" + "[".repeat(40) + "1" + "]".repeat(40) + "}}}", "AST_LIMIT"],
  ["module.exports={theme:{spacing:{x:[" + "1,".repeat(12500) + "]}}}", "AST_LIMIT"],
  ["module.exports={theme:{spacing:{x:[" + ("'" + "a ".repeat(2000) + "',").repeat(34) + "]}}}", "OUTPUT_LIMIT"],
] as const)("records bounded failure %#", async (text, reason) => {
  setup(text);
  const result = await extractDesignTokens(dir);
  expect(result.status).toBe("failed");
  expect(result.warnings).toContain(reason);
  expect(result.tokens).toEqual({ theme: {}, extend: {} });
  expect(readFileSync(join(dir, "tokens.json")).length).toBeLessThan(128 * 1024);
});

it.each([
  [{ sha256: "0".repeat(64) }, "INTEGRITY"],
  [{ sizeBytes: 2 }, "INTEGRITY"],
  [{ status: "failed" }, "NOT_DOWNLOADED"],
  [{ localPath: "outside.js" }, "INVALID_PATH"],
  [{ localPath: "../outside.js" }, "INVALID_MANIFEST"],
] as const)("checks manifest and local config before parsing %#", async (override, reason) => {
  setup("not javascript @@", override);
  expect(await extractDesignTokens(dir)).toMatchObject({ status: "failed", warnings: [reason] });
});

it("omits sensitive values and records static siblings", async () => {
  setup("module.exports={ theme:{colors:{good:'#eee', other:'https://example.invalid/?token=private', bad:'sk-example-secret'}}}");
  const result = await extractDesignTokens(dir);
  expect(result.status).toBe("partial");
  expect(result.tokens.theme.colors).toEqual({ good: "#eee" });
  expect(readFileSync(join(dir, "tokens.json"), "utf8")).not.toMatch(/private|secret|https/);
});
