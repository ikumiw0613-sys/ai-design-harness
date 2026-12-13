import { createHash } from "node:crypto";
import { open, realpath, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import ts from "typescript";
import {
  AssetManifest, DesignTokens, TokenCategory, TokenKey, type TokenValue, type TokenWarning,
} from "./schema.js";

const configLimit = 256 * 1024;
const outputLimit = 128 * 1024;
type Source = DesignTokens["source"];
type Table = Record<string, TokenValue>;

function report(source: Source, warning?: TokenWarning): DesignTokens {
  return { schemaVersion: 1, scope: "static-literals-only", status: "failed", source,
    tokens: { theme: {}, extend: {} }, overrides: [], skipped: [], warnings: warning ? [warning] : [] };
}

class Rejected extends Error {
  readonly reason: TokenWarning;
  constructor(reason: TokenWarning) { super(reason); this.reason = reason; }
}

async function boundedFile(root: string, path: string, limit: number) {
  const file = join(root, path);
  if (await realpath(file) !== file) throw new Rejected("INVALID_PATH");
  const handle = await open(file, "r");
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.nlink !== 1) throw new Rejected("INVALID_PATH");
    if (stat.size > limit) throw new Rejected("SIZE_LIMIT");
    const buffer = Buffer.alloc(stat.size + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    if (offset !== stat.size) throw new Rejected("INTEGRITY");
    return buffer.subarray(0, offset);
  } finally { await handle.close(); }
}

function parseJs(text: string) {
  const name = "tailwind.config.js";
  const file = ts.createSourceFile(name, text, ts.ScriptTarget.Latest, false, ts.ScriptKind.JS);
  let count = 0;
  function visit(node: ts.Node, depth: number) {
    if (depth > 32 || ++count > 12000) throw new Rejected("AST_LIMIT");
    ts.forEachChild(node, child => visit(child, depth + 1));
  }
  visit(file, 0);
  // A single in-memory file and no module resolution, emit or diagnostic text.
  const program = ts.createProgram([name], { allowJs: true, noResolve: true, noLib: true, types: [], noEmit: true }, {
    getSourceFile: path => path === name ? file : undefined, fileExists: path => path === name,
    readFile: () => undefined, getDefaultLibFileName: () => "", getCurrentDirectory: () => "",
    getCanonicalFileName: path => path, useCaseSensitiveFileNames: () => true,
    getNewLine: () => "\n", writeFile: () => { throw new Rejected("SYNTAX"); },
  });
  if (program.getSyntacticDiagnostics(file).length) throw new Rejected("SYNTAX");
  return file;
}

function target(expr: ts.Expression): string | undefined {
  if (ts.isIdentifier(expr)) return expr.text;
  if (ts.isPropertyAccessExpression(expr)) return target(expr.expression) + "." + expr.name.text;
}

function unsafe(text: string) {
  return /[\x00-\x1f]|:\/\/|(?:data|javascript):|url\s*\(|bearer\s|sk-[\w-]{8}|AIza|gh[pousr]_|github_pat_|AKIA|(?:api[_-]?key|password|secret|access[_-]?token)|[A-Za-z0-9+/=_-]{48}/i.test(text);
}

function extract(text: string, source: Source) {
  const file = parseJs(text);
  const result = report(source);
  function skip(path: string[], reason: TokenWarning) {
    if (result.skipped.length >= 512) throw new Rejected("OUTPUT_LIMIT");
    result.skipped.push({ path, reason });
    if (!result.warnings.includes(reason)) result.warnings.push(reason);
  }
  function properties(expr: ts.Expression, path: string[]) {
    const map = new Map<string, ts.Expression>();
    if (!ts.isObjectLiteralExpression(expr)) {
      skip(path, "DYNAMIC");
      return map;
    }
    for (const prop of expr.properties) {
      const name = prop.name;
      if (!name || !(ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name))) {
        skip(path, "DYNAMIC");
        continue;
      }
      const key = name.text;
      if (["__proto__", "constructor", "prototype"].includes(key)) throw new Rejected("UNSAFE_KEY");
      if (!TokenKey.safeParse(key).success || unsafe(key)) {
        skip(path, "UNSAFE_KEY");
        continue;
      }
      if (map.delete(key)) skip([...path, key], "DUPLICATE");
      if (!ts.isPropertyAssignment(prop)) skip([...path, key], "DYNAMIC");
      else map.set(key, prop.initializer);
    }
    return map;
  }

  function literal(expr: ts.Expression, path: string[]): TokenValue | undefined {
    if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) {
      if (expr.text.length <= 4096 && !unsafe(expr.text)) return expr.text;
      skip(path, "UNSAFE_VALUE");
    } else if (ts.isNumericLiteral(expr) && Number.isFinite(Number(expr.text))) {
      return Number(expr.text);
    } else if (ts.isArrayLiteralExpression(expr)) {
      const array: TokenValue[] = [];
      for (const [i, child] of expr.elements.entries()) {
        const value = literal(child, [...path, String(i)]);
        if (value === undefined) return undefined; // Never shift a tuple by dropping a dynamic member.
        array.push(value);
      }
      if (array.length) return array;
      skip(path, "NO_TOKENS");
    } else if (ts.isObjectLiteralExpression(expr)) {
      const table: Table = Object.create(null);
      for (const [key, child] of properties(expr, path)) {
        const value = literal(child, [...path, key]);
        if (value !== undefined) table[key] = value;
      }
      if (Object.keys(table).length) return table;
      if (!expr.properties.length) skip(path, "NO_TOKENS");
    } else skip(path, "DYNAMIC");
  }

  let config: ts.Expression | undefined;
  for (const stmt of file.statements) {
    let candidate: ts.Expression | undefined;
    if (ts.isExportAssignment(stmt) && !stmt.isExportEquals) candidate = stmt.expression;
    if (ts.isExpressionStatement(stmt) && ts.isBinaryExpression(stmt.expression)) {
      const { left, operatorToken, right } = stmt.expression;
      if (operatorToken.kind === ts.SyntaxKind.EqualsToken &&
        ["module.exports", "tailwind.config", "globalThis.tailwind.config"].includes(target(left) ?? "")) candidate = right;
    }
    if (!candidate) skip(["statement", String(file.getLineAndCharacterOfPosition(stmt.getStart(file)).line + 1)], "DYNAMIC");
    else if (config) throw new Rejected("AMBIGUOUS_CONFIG");
    else config = candidate;
  }
  if (!config) throw new Rejected("UNSUPPORTED_CONFIG");
  const root = properties(config, []);
  for (const key of root.keys()) if (key !== "theme") skip([key], "UNSUPPORTED_CATEGORY");
  const theme = root.get("theme");
  if (!theme) { skip(["theme"], "NO_TOKENS"); return result; }
  const base = properties(theme, ["theme"]);
  const extend = base.get("extend");
  base.delete("extend");
  function layer(entries: Map<string, ts.Expression>, source: "theme" | "extend") {
    for (const [key, expr] of entries) {
      const path = source === "theme" ? ["theme", key] : ["theme", "extend", key];
      const category = TokenCategory.safeParse(key);
      if (!category.success) { skip(path, "UNSUPPORTED_CATEGORY"); continue; }
      if (!ts.isObjectLiteralExpression(expr)) { skip(path, "DYNAMIC"); continue; }
      const table = literal(expr, path);
      if (isTable(table)) result.tokens[source][category.data] = table;
    }
  }
  layer(base, "theme");
  if (extend) layer(properties(extend, ["theme", "extend"]), "extend");

  // Record literal collisions in the two layers, without simulating Tailwind's merge.
  function collisions(a: Table, b: Table, path: string[]) {
    for (const [key, value] of Object.entries(b)) {
      if (!Object.hasOwn(a, key)) continue;
      const prior = a[key];
      if (isTable(prior) && isTable(value)) collisions(prior, value, [...path, key]);
      else result.overrides.push([...path, key]);
    }
  }
  for (const key of TokenCategory.options) {
    const a = result.tokens.theme[key], b = result.tokens.extend[key];
    if (a && b) collisions(a, b, [key]);
  }
  if (!Object.keys(result.tokens.theme).length && !Object.keys(result.tokens.extend).length) skip(["theme"], "NO_TOKENS");
  else result.status = result.skipped.length ? "partial" : "complete";
  return result;
}

function isTable(value: TokenValue | undefined): value is Table {
  return typeof value === "object" && !Array.isArray(value);
}

// Only the directory produced by ST-005 is accepted. No user-supplied config path.
export async function extractDesignTokens(directory: string): Promise<DesignTokens> {
  const root = resolve(directory);
  if (await realpath(root) !== root) throw new Rejected("INVALID_PATH");
  let source: Source = null;
  let result: DesignTokens;
  let fallback: TokenWarning = "INVALID_MANIFEST";
  try {
    const raw = await boundedFile(root, "asset-manifest.json", 1024 * 1024);
    const manifest = AssetManifest.parse(JSON.parse(raw.toString("utf8")));
    const configs = manifest.assets.filter(a => a.kind === "design-config");
    if (!configs.length) throw new Rejected("NOT_PROVIDED");
    if (configs.length !== 1) throw new Rejected("AMBIGUOUS_CONFIG");
    const config = configs[0];
    if (config.status !== "downloaded" || !config.localPath || !config.sourcePath || !config.sha256) {
      throw new Rejected("NOT_DOWNLOADED");
    }
    source = { sourcePath: config.sourcePath, localPath: config.localPath, sha256: config.sha256 };
    if (!/^assets\/[^/]+\.js$/.test(config.localPath) || !/(^|\/)tailwind\.config\.js$/.test(config.sourcePath)) {
      throw new Rejected("INVALID_PATH");
    }
    fallback = "INTEGRITY";
    const buffer = await boundedFile(root, config.localPath, configLimit);
    if (buffer.length !== config.sizeBytes || createHash("sha256").update(buffer).digest("hex") !== config.sha256) {
      throw new Rejected("INTEGRITY");
    }
    fallback = "SYNTAX";
    const text = new TextDecoder("utf8", { fatal: true }).decode(buffer);
    const key = process.env.STITCH_API_KEY?.trim();
    if (key && text.includes(key)) throw new Rejected("UNSAFE_VALUE");
    result = extract(text, source);
    if (Buffer.byteLength(JSON.stringify(result)) + 1 > outputLimit) throw new Rejected("OUTPUT_LIMIT");
  } catch (error) {
    result = report(source, error instanceof Rejected ? error.reason : error instanceof RangeError ? "AST_LIMIT" : fallback);
  }
  const verified = DesignTokens.parse(result);
  if (await realpath(root) !== root) throw new Rejected("INVALID_PATH");
  await writeFile(join(root, "tokens.json"), JSON.stringify(verified) + "\n", { flag: "wx", mode: 0o600 });
  return verified;
}
