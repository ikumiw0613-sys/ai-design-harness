// Trusted image entry point. Only the bounded JSON result goes to stdout.
import { createHash } from "node:crypto";
import { build, preview } from "/opt/gallery/node_modules/vite/dist/node/index.js";

process.env.PLAYWRIGHT_BROWSERS_PATH = "0";
const { chromium } = await import("playwright-core");
const conditions = JSON.parse(process.argv[2]);
const { url, timeoutMs } = conditions;

// Observe the actual selected resource, never fetch a replacement to prove usage.
async function firstCard(page, responses) {
  const target = await page.evaluate(async () => {
    const cards = document.querySelectorAll("#root article");
    const buttons = document.querySelectorAll("#root button#work-01");
    const images = buttons[0]?.querySelectorAll("img");
    if (buttons.length !== 1 || !cards[0]?.contains(buttons[0]) || images.length !== 1
      || buttons[0].getAttribute("aria-label") !== "View Quiet Shapes by Mika Sato") return null;
    const img = images[0];
    let loaded = false;
    try {
      await img.decode();
      loaded = img.complete && img.naturalWidth > 0 && img.naturalHeight > 0;
    } catch { /* failed decode */ }
    const rect = img.getBoundingClientRect();
    const left = Math.max(0, rect.left), top = Math.max(0, rect.top);
    const right = Math.min(innerWidth, rect.right), bottom = Math.min(innerHeight, rect.bottom);
    const visible = img.checkVisibility({ opacityProperty: true, visibilityProperty: true })
      && right - left >= 2 && bottom - top >= 2
      && document.elementFromPoint((left + right) / 2, (top + bottom) / 2) === img;
    return { src: img.currentSrc, loaded, visible };
  });
  if (!target) return { position: false, loaded: false, visible: false, sha256: null };
  const { src, loaded, visible } = target;
  let sha256 = null;
  if (loaded) {
    const response = responses.get(src);
    // Vite can inline small JPEGs. Neither URLs nor image bodies leave this check.
    const bytes = src.startsWith("data:image/jpeg;base64,") ? Buffer.from(src.slice(src.indexOf(",") + 1), "base64")
      : response?.ok() ? await response.body() : undefined;
    if (bytes) sha256 = createHash("sha256").update(bytes).digest("hex");
  }
  return { position: true, loaded, visible, sha256 };
}

async function shoot(browser, { name, width, height }) {
  const context = await browser.newContext({ ...conditions.context, viewport: { width, height } });
  let timer;
  try {
    await context.route("**/*", route => new URL(route.request().url()).origin === new URL(url).origin
      ? route.continue() : route.abort());
    const page = await context.newPage();
    const checks = { javascriptErrors: 0, pageErrors: 0, brokenImages: 0, horizontalOverflow: false };
    const failedImages = new Set();
    function failed(request) {
      if (request.resourceType() === "image") failedImages.add(request.url());
      else checks.pageErrors++;
    }
    page.on("pageerror", () => checks.javascriptErrors++);
    page.on("requestfailed", failed);
    const responses = new Map();
    page.on("response", response => {
      if (response.status() >= 400) failed(response.request());
      if (conditions.verifyFirstCard && response.request().resourceType() === "image") responses.set(response.url(), response);
    });
    async function render() {
      const response = await page.goto(url, { waitUntil: "load", timeout: timeoutMs });
      if (!response?.ok() || page.url() !== url) throw new Error("navigation");
      await page.addStyleTag({ content: "*,*::before,*::after{animation:none!important;transition:none!important;caret-color:transparent!important}" });
      const layout = await page.evaluate(async () => {
        await document.fonts.ready;
        const images = [...document.images];
        const broken = [];
        await Promise.all(images.map(async img => {
          img.loading = "eager";
          try { await img.decode(); } catch { broken.push(img.currentSrc || img.src); }
        }));
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        return { broken, overflow: document.documentElement.scrollWidth > innerWidth };
      });
      for (const src of layout.broken) failedImages.add(src);
      checks.horizontalOverflow = layout.overflow;
      const png = await page.screenshot({ type: "png", animations: conditions.animations,
        fullPage: conditions.fullPage, timeout: timeoutMs });
      if (page.url() !== url) throw new Error("navigation");
      checks.brokenImages = failedImages.size;
      const image = conditions.verifyFirstCard ? await firstCard(page, responses) : undefined;
      return { name, checks, image, png: png.toString("base64") };
    }
    return await Promise.race([render(), new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error("timeout")), timeoutMs);
    })]);
  } finally {
    clearTimeout(timer);
    await context.close();
  }
}

let server, browser;
let stage = 10;
try {
  const options = { configFile: false, logLevel: "silent", root: process.cwd() };
  await build(options);
  stage = 11;
  server = await preview({ ...options, preview: { host: "127.0.0.1", port: 4173, strictPort: true, open: false } });
  const health = await fetch(url, { signal: AbortSignal.timeout(5000), redirect: "error" });
  if (!health.ok) throw new Error("server");
  await health.body?.cancel();
  stage = 12;
  browser = await chromium.launch({ headless: true, timeout: timeoutMs });
  stage = 13;
  const shots = [];
  for (const view of conditions.viewports) shots.push(await shoot(browser, view));
  process.stdout.write(JSON.stringify({ chromium: browser.version(), shots }));
} catch (error) {
  process.exitCode = error.name === "TimeoutError" || error.message === "timeout" ? 124 : stage;
} finally {
  try { await browser?.close(); } finally { await server?.close(); }
}
