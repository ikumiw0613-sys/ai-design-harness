import { createHash } from "node:crypto";
import { lstat, mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { StitchError, withScreenAssets } from "../providers/stitch.js";
import { Asset, AssetManifest, type AssetReview, DesignBundle, ProjectPath } from "./schema.js";

type Reason = NonNullable<Asset["reason"]>;
const hash = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

export function conditionsKnown(asset: Asset, review: AssetReview) {
  if (asset.status !== "downloaded" || asset.terms.localUse === "prohibited"
    || review.id !== asset.id || review.sha256 !== asset.sha256 || review.origin === "unknown"
    || review.license === "prohibited") return false;
  if (review.origin === "own") return review.thirdParty === "none" && review.termsStatus === "not-applicable";
  if (review.termsStatus !== "reviewed" || !review.termsRef) return false;
  if (review.origin === "ai") {
    if (!review.generator || review.thirdParty === "unknown") return false;
    if (review.thirdParty === "none") return true;
  }
  return review.thirdParty === "present" && review.license === "verified";
}

export function mayUse(asset: Asset, review: AssetReview) {
  return conditionsKnown(asset, review) && review.localUse === "allowed" && review.externalAI === "allowed";
}

export function replaceable(a: Asset) {
  return a.kind === "image" && !!a.sourcePath && (a.status === "downloaded"
    || (a.status === "unavailable" && a.reason === "UNSUPPORTED")
    || (a.status === "failed" && a.reason === "REQUEST"));
}

// Resolve on the virtual project tree. Reject escapes before any normalization.
export function resolveAssetPath(source: string, ref: string) {
  if (!ProjectPath.safeParse(source).success || !ref || ref.length > 512 || /[^A-Za-z0-9._/-]/.test(ref)) return;
  const parts = source.split("/").slice(0, -1);
  for (const part of ref.split("/")) {
    if (!part) return;
    if (part === "..") { if (!parts.pop()) return; }
    else if (part !== ".") parts.push(part);
  }
  const result = parts.join("/");
  if (ProjectPath.safeParse(result).success) return result;
}

// A bounded start-tag scanner for generated HTML. Quoted attributes, comments
// and raw text are consumed separately. Never evaluate scripts or expand entities.
function scan(html: string, visit: (tag: string, attrs: Map<string, string>, body: string) => void) {
  const start = /<([a-zA-Z][\w:-]*)/y;
  const attribute = /[^\s=/>]+/y;
  const unquoted = /[^\s>]+/y;
  let pos = 0;
  while ((pos = html.indexOf("<", pos)) !== -1) {
    if (html.startsWith("<!--", pos)) {
      const end = html.indexOf("-->", pos + 4);
      if (end < 0) return;
      pos = end + 3;
      continue;
    }
    start.lastIndex = pos;
    const tag = start.exec(html)?.[1].toLowerCase();
    if (!tag) { pos++; continue; }
    pos = start.lastIndex;
    const attrs = new Map<string, string>();
    while (pos < html.length && html[pos] !== ">") {
      if (/[\s/]/.test(html[pos])) { pos++; continue; }
      attribute.lastIndex = pos;
      const name = attribute.exec(html)?.[0].toLowerCase();
      if (!name) { pos++; continue; }
      pos = attribute.lastIndex;
      while (/\s/.test(html[pos])) pos++;
      let value = "";
      if (html[pos] === "=") {
        pos++;
        while (/\s/.test(html[pos])) pos++;
        const quote = html[pos];
        if (quote === '"' || quote === "'") {
          const end = html.indexOf(quote, ++pos);
          if (end < 0) throw new Error("INVALID_HTML");
          value = html.slice(pos, end);
          pos = end + 1;
        } else {
          unquoted.lastIndex = pos;
          value = unquoted.exec(html)?.[0] ?? "";
          pos += value.length;
        }
      }
      if (!attrs.has(name)) attrs.set(name, value);
    }
    pos++;
    let body = "";
    if (["script", "style", "title", "textarea"].includes(tag)) {
      const close = new RegExp("</" + tag + "\\s*>", "ig");
      close.lastIndex = pos;
      const end = close.exec(html);
      body = html.slice(pos, end?.index);
      pos = end ? close.lastIndex : html.length;
    }
    visit(tag, attrs, body);
  }
}

export function discoverHtmlAssets(html: string, source: string) {
  const assets = new Map<string, Asset>();
  const embedded = new Set<"inline-css" | "inline-svg">();
  let element = 0, count = 0;
  function add(ref: string, usage: string, need: "required" | "optional" | "review", kind: Asset["kind"]) {
    if (++count > 512) throw new Error("LIMIT");
    const path = resolveAssetPath(source, ref);
    const key = path ?? (ref ? "#" + ref : "#" + usage);
    const data = /^\s*data:/i.test(ref);
    const config = kind === "design-config";
    const supported = path && (config ? /(^|\/)tailwind\.config\.js$/.test(path)
      : kind === "image" && /\.jpe?g$/i.test(path));
    const item = assets.get(key) ?? Asset.parse({
      id: "asset-" + (assets.size + 1), kind: data ? "unsupported" : kind, sourcePath: path,
      usage: data ? "data-uri" : usage, required: false, terms: { localUse: "unknown", redistribution: "unknown" },
      ...(supported ? { status: "discovered" } : !path && ref && !data
        ? { status: "blocked", reason: "PATH" } : { status: "unavailable", reason: "UNSUPPORTED" }),
    });
    (item.references ??= []).push({ element, usage });
    if (need === "required") {
      item.required = true;
      if (supported) {
        item.kind = kind;
        item.status = "discovered";
        delete item.reason;
        delete item.needsDecision;
      }
    }
    if (need === "review" && !item.required) item.needsDecision = true;
    assets.set(key, item);
    if (assets.size > 50) throw new Error("LIMIT");
  }
  function css(text: string) {
    embedded.add("inline-css");
    const tokens = /\/\*[\s\S]*?\*\/|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|url\((?:\s*"([^"]*)"\s*|\s*'([^']*)'\s*|([^)]*))\)|@import\s+["']([^"']+)["']|font-family\s*:/gi;
    for (const m of text.matchAll(tokens)) {
      if (m[4]) add(m[4], "stylesheet", "review", "unsupported");
      else if (/^font-family/i.test(m[0])) add("", "font-family", "optional", "font-reference");
      else if (/^url/i.test(m[0])) {
        const url = m[1] ?? m[2] ?? m[3].trim();
        if (url.startsWith("#")) continue;
        if (/\.(woff2?|ttf|otf)(?:[?#]|$)/i.test(url)) add(url, "css-font", "optional", "font-reference");
        else add(url, "css-url", "review", "image");
      }
    }
  }
  let stopReason: Reason | undefined;
  try {
    scan(html, (tag, attrs, body) => {
      element++;
      const src = attrs.get("src");
      const href = attrs.get("href");
      if (tag === "base" && href) throw new Error("PATH");
      if (tag === "img" || tag === "source") {
        if (src !== undefined) add(src, tag + "-src", "required", "image");
        for (const candidate of (attrs.get("srcset") ?? "").matchAll(/(?:^|,)\s*(data:[^\s]+|[^\s,]+)[^,]*/gi)) {
          add(candidate[1], tag + "-srcset", "required", "image");
        }
      }
      if (tag === "script" && src) {
        if (/tailwind\.config\./i.test(src)) add(src, "tailwind", "required", "design-config");
        else add(src, "script", "review", "unsupported");
      }
      if (tag === "link" && href) {
        const rel = attrs.get("rel") ?? "";
        if (/icon/i.test(rel) || /material[+ _-]?(symbols|icons)|fontawesome/i.test(href)) add(href, "icon-link", "optional", "icon-reference");
        else if (attrs.get("as") === "font" || /^https:\/\/fonts\.(googleapis|gstatic)\.com\//i.test(href)) add(href, "font-link", "optional", "font-reference");
        else if (/stylesheet/i.test(rel)) add(href, "stylesheet", "review", "unsupported");
      }
      if (tag === "svg") embedded.add("inline-svg");
      if (tag === "image" || tag === "feimage" || tag === "use") {
        for (const ref of [href, attrs.get("xlink:href")]) {
          if (ref && !ref.startsWith("#")) add(ref, "svg-href", "required", "image");
        }
      }
      if (/\b(material-(symbols|icons)|fa[srb]?\b)/i.test(attrs.get("class") ?? "")) add("", "icon-class", "optional", "icon-reference");
      if (tag === "style") css(body);
      if (attrs.has("style")) css(attrs.get("style") ?? "");
    });
    // Omitting a file cannot remove an embedded payload from the HTML sent to Codex.
    if ([...assets.values()].some(a => a.usage === "data-uri")) stopReason = "INVALID";
  } catch (error) {
    stopReason = error instanceof Error && error.message === "LIMIT" ? "LIMIT" : "INVALID";
  }
  return { assets: [...assets.values()], embedded: [...embedded], stopReason };
}

function reasonFor(error: unknown, deadline: AbortSignal): Reason {
  if (deadline.aborted) return "TIMEOUT";
  if (!(error instanceof StitchError)) return "SAVE";
  if (error.details.reason?.endsWith("_LIMIT")) return "LIMIT";
  if (error.details.reason === "SCREEN_CHANGED" || error.code === "PROJECT") return "INTEGRITY";
  switch (error.code) {
    case "AUTH": case "QUOTA": case "SESSION": case "TIMEOUT": return error.code;
    case "RESPONSE": return "INVALID";
    default: return "REQUEST";
  }
}

export async function collectAssets(
  screen: { bundle: DesignBundle; directory: string },
  options: Pick<Parameters<typeof withScreenAssets>[1], "env" | "fetch" | "onProgress"> = {},
) {
  const deadline = AbortSignal.timeout(300_000);
  const bundle = DesignBundle.parse(screen.bundle);
  const dir = resolve(screen.directory);
  const file = join(dir, bundle.htmlPath);
  const origin = bundle.assets.find(a => a.kind === "html" && a.localPath === bundle.htmlPath);
  const env = options.env ?? process.env;
  const key = env.STITCH_API_KEY?.trim();
  if (await realpath(dir) !== dir || await realpath(file) !== file || !(await lstat(file)).isFile()
    || !origin?.sha256 || !origin.sizeBytes || origin.sizeBytes > 10 * 1024 * 1024
    || (await lstat(file)).size !== origin.sizeBytes || bundle.assets.some(a => a.references)
    || (env.STITCH_PROJECT_ID && env.STITCH_PROJECT_ID.trim() !== bundle.projectId)) throw new Error("INVALID_SCREEN");
  const bytes = await readFile(file);
  if (hash(bytes) !== origin.sha256 || (key && bytes.includes(key))) throw new Error("INVALID_SCREEN");
  const found = discoverHtmlAssets(new TextDecoder("utf8", { fatal: true }).decode(bytes), bundle.sourceHtmlPath);
  let stop: Reason | undefined = found.stopReason;
  const target = join(dir, "assets");
  const pending = found.assets.filter(a => a.status === "discovered");
  let total = 0;
  // Exclusive directory creation prevents reusing a stale directory or junction.
  await mkdir(target, { mode: 0o700 });
  if (!stop && pending.length) {
    try {
      await withScreenAssets({ ...bundle, sha256: origin.sha256 }, {
        ...options, env: { STITCH_API_KEY: key, STITCH_PROJECT_ID: bundle.projectId },
      }, deadline, async get => {
        for (const item of pending) {
          if (deadline.aborted) stop = "TIMEOUT";
          if (stop) break;
          try {
            if (!item.sourcePath) throw new Error("INVALID_PATH");
            const asset = await get(item.sourcePath);
            total += asset.digest.length;
            if (total > 50 * 1024 * 1024) throw new StitchError("RESPONSE", { reason: "TOTAL_SIZE_LIMIT" });
            if (deadline.aborted) throw new StitchError("TIMEOUT");
            const name = item.id + (item.kind === "image" ? ".jpg" : ".js");
            const dest = join(target, name);
            if (await realpath(target) !== target || !(await lstat(target)).isDirectory()) throw new Error("INVALID_DIRECTORY");
            await writeFile(dest, asset.digest, { flag: "wx", mode: 0o600 });
            if (await realpath(dest) !== dest || hash(await readFile(dest)) !== asset.sha256) throw new Error("SAVE");
            Object.assign(item, Asset.parse({ ...item, status: "downloaded", localPath: "assets/" + name,
              sha256: asset.sha256, sizeBytes: asset.digest.length, mimeType: asset.mime, ...asset.dimensions }));
          } catch (error) {
            item.status = "failed";
            item.reason = reasonFor(error, deadline);
            if (item.reason !== "INVALID" && item.reason !== "REQUEST") stop = item.reason;
          }
        }
      });
    } catch (error) {
      stop = reasonFor(error, deadline);
    }
  }
  if (deadline.aborted) stop = "TIMEOUT";
  for (const item of pending) {
    if (item.status === "discovered") {
      item.status = "blocked";
      item.reason = stop ?? "REQUEST";
    }
  }
  const manifest = AssetManifest.parse({ ...bundle, assets: [...bundle.assets, ...found.assets], stopReason: stop });
  if (await realpath(dir) !== dir) throw new Error("INVALID_DIRECTORY");
  await writeFile(join(dir, "asset-manifest.json"), JSON.stringify(manifest, null, 2) + "\n", { flag: "wx", mode: 0o600 });
  const failed = stop || manifest.assets.some(a => a.required && a.status !== "downloaded" && !replaceable(a));
  const review = found.embedded.length > 0 || manifest.assets.some(a => a.needsDecision || a.status !== "downloaded");
  return { manifest, embedded: found.embedded, status: failed ? "failed" : review ? "needs-review" : "complete" } as const;
}
