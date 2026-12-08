#!/usr/bin/env node
/**
 * Browser responsiveness profile for the performance harness.
 *
 * Usage: bun run perf:ui -- [--scale medium|large|xlarge] [--standin-delay MS]
 *                           [--json] [--strict] [--headed]
 *
 * Runs the production build (`make build` first) against a synthetic
 * database under the system temp directory and the local GitHub stand-in,
 * then drives Chromium through the interactions the performance spec
 * budgets (SC-001 to SC-009) and prints one line per check. Nothing reaches
 * GitHub and the real inbox database is never opened.
 *
 * Budgets are reported, not enforced: the run exits 0 unless a step fails.
 * Pass --strict to exit 1 when any budget is missed.
 *
 * Needs Chromium for Playwright: `bun x playwright install chromium`.
 */
import { spawn, execFileSync } from "node:child_process";
import { existsSync, mkdirSync, realpathSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "@playwright/test";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const PERF_NOW = "2026-01-15T12:00:00Z";
const TOKEN = "perf-stand-in-token";
const SCALES = ["medium", "large", "xlarge"];
const ROW = 'li[id^="notification-"]';

// ---------------------------------------------------------------------------
// Arguments

function parseArgs(argv) {
  const options = { scale: "large", standinDelay: 300, json: false, strict: false, headed: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const [name, inline] = arg.includes("=") ? arg.split(/=(.*)/s) : [arg, undefined];
    const value = () => inline ?? argv[(i += 1)];
    if (name === "--scale") options.scale = value();
    else if (name === "--standin-delay") options.standinDelay = Number(value());
    else if (name === "--json") options.json = true;
    else if (name === "--strict") options.strict = true;
    else if (name === "--headed") options.headed = true;
    else if (name === "--help" || name === "-h") {
      console.log(
        "Usage: bun run perf:ui -- [--scale medium|large|xlarge] [--standin-delay MS] [--json] [--strict] [--headed]"
      );
      process.exit(0);
    } else throw new Error(`unknown option: ${arg}`);
  }
  if (!SCALES.includes(options.scale)) throw new Error(`unknown scale: ${options.scale}`);
  if (!Number.isFinite(options.standinDelay) || options.standinDelay < 0) {
    throw new Error("--standin-delay needs a non-negative number of milliseconds");
  }
  return options;
}

// ---------------------------------------------------------------------------
// Processes

function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

const children = [];

function start(command, args, env) {
  const child = spawn(command, args, {
    cwd: ROOT,
    env: { ...process.env, ...env },
    stdio: ["ignore", "pipe", "pipe"],
    detached: true,
  });
  let log = "";
  const keep = (chunk) => {
    log = (log + chunk.toString()).slice(-4000);
  };
  child.stdout.on("data", keep);
  child.stderr.on("data", keep);
  children.push(child);
  return { child, log: () => log };
}

function stopAll() {
  for (const child of children) {
    try {
      process.kill(-child.pid, "SIGTERM");
    } catch {
      // Already gone.
    }
  }
}

async function waitForUrl(url, proc, timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (proc.child.exitCode !== null) {
      throw new Error(`process exited before ${url} answered:\n${proc.log()}`);
    }
    try {
      const res = await fetch(url);
      if (res.ok) return;
    } catch {
      // Not up yet.
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error(`${url} did not answer within ${timeoutMs / 1000}s:\n${proc.log()}`);
}

// ---------------------------------------------------------------------------
// In-page instrumentation, installed before any application script runs.

function instrument() {
  const perf = {
    longTasks: [],
    inputs: [],
    skeletonMounts: 0,
    firstRowAt: null,
  };
  window.__perf = perf;
  try {
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        perf.longTasks.push({ start: entry.startTime, duration: entry.duration });
      }
    }).observe({ type: "longtask", buffered: true });
  } catch {
    // Long Task timing is Chromium-only; the profile always runs Chromium.
  }
  // Key press to the frame after it: the handlers, React's commit and the
  // paint. A timeout scheduled from the animation frame runs after paint.
  window.addEventListener(
    "keydown",
    (event) => {
      const start = event.timeStamp;
      const key = event.key;
      requestAnimationFrame(() =>
        setTimeout(() => perf.inputs.push({ key, ms: performance.now() - start }), 0)
      );
    },
    { capture: true }
  );
  const watch = () => {
    new MutationObserver((records) => {
      for (const record of records) {
        for (const node of record.addedNodes) {
          if (!(node instanceof Element)) continue;
          if (
            node.matches?.('[aria-label="Loading inbox"]') ||
            node.querySelector?.('[aria-label="Loading inbox"]')
          ) {
            perf.skeletonMounts += 1;
          }
          if (
            perf.firstRowAt === null &&
            (node.matches?.('li[id^="notification-"]') ||
              node.querySelector?.('li[id^="notification-"]'))
          ) {
            perf.firstRowAt = performance.now();
          }
        }
      }
    }).observe(document.documentElement, { childList: true, subtree: true });
  };
  if (document.documentElement) watch();
  else document.addEventListener("DOMContentLoaded", watch, { once: true });
}

/**
 * Counts Radix tooltip providers and tooltip roots by walking the React
 * fiber tree. Radix names every context provider "<Name>Provider", so a
 * real TooltipProvider shows up as "TooltipProviderProvider" and each
 * Tooltip root as "TooltipProvider".
 */
function countTooltips() {
  const host = document.querySelector("body *");
  const key = host && Object.keys(host).find((k) => k.startsWith("__reactFiber$"));
  if (!key) return { providers: -1, roots: -1 };
  let fiber = host[key];
  while (fiber.return) fiber = fiber.return;
  const counts = { providers: 0, roots: 0 };
  const stack = [fiber];
  while (stack.length > 0) {
    const node = stack.pop();
    const name = node.type?.displayName;
    if (name === "TooltipProviderProvider") counts.providers += 1;
    else if (name === "TooltipProvider") counts.roots += 1;
    if (node.sibling) stack.push(node.sibling);
    if (node.child) stack.push(node.child);
  }
  return counts;
}

// ---------------------------------------------------------------------------
// Measurement helpers

function percentile(values, p) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[Math.max(0, index)];
}

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function taskDurationMs(cdp) {
  const { metrics } = await cdp.send("Performance.getMetrics");
  return (metrics.find((m) => m.name === "TaskDuration")?.value ?? 0) * 1000;
}

async function heapUsed(cdp) {
  const { metrics } = await cdp.send("Performance.getMetrics");
  return metrics.find((m) => m.name === "JSHeapUsedSize")?.value ?? 0;
}

/** Presses a key `times` times, `gapMs` apart, and returns the per-press latencies. */
async function pressPaced(page, key, times, gapMs = 120) {
  await page.evaluate(() => {
    window.__perf.inputs = [];
  });
  for (let i = 0; i < times; i += 1) {
    await page.keyboard.press(key);
    await pause(gapMs);
  }
  await pause(150);
  return page.evaluate((k) => window.__perf.inputs.filter((i) => i.key === k).map((i) => i.ms), key);
}

/**
 * Clicks the element `find()` returns and resolves once `ready(before)`
 * holds and a frame has painted, measured on the page's own clock.
 * `before` is `snapshot()` taken just ahead of the click. Resolves null
 * when the element is missing or the condition never holds.
 */
async function clickUntil(page, { find, ready, snapshot = "() => null" }, timeoutMs = 15_000) {
  return page.evaluate(
    async ({ find, ready, snapshot, timeoutMs }) => {
      const fn = (source) => new Function(`return (${source});`)();
      const target = fn(find)();
      if (!target) return null;
      const before = fn(snapshot)();
      const isReady = fn(ready);
      const start = performance.now();
      target.click();
      const ok = await new Promise((resolve) => {
        const check = () => {
          if (isReady(before)) return resolve(true);
          if (performance.now() - start > timeoutMs) return resolve(false);
          requestAnimationFrame(check);
        };
        requestAnimationFrame(check);
      });
      if (!ok) return null;
      await new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve, 0)));
      return performance.now() - start;
    },
    { find, ready, snapshot, timeoutMs }
  );
}

/** Dispatches a key at the focused element, then waits for `ready()`. */
async function keyUntil(page, key, ready, arg = null, timeoutMs = 10_000) {
  return page.evaluate(
    async ({ key, ready, arg, timeoutMs }) => {
      const isReady = new Function(`return (${ready});`)();
      const start = performance.now();
      (document.activeElement ?? document.body).dispatchEvent(
        new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true })
      );
      const ok = await new Promise((resolve) => {
        const check = () => {
          if (isReady(arg)) return resolve(true);
          if (performance.now() - start > timeoutMs) return resolve(false);
          requestAnimationFrame(check);
        };
        requestAnimationFrame(check);
      });
      return ok ? performance.now() - start : null;
    },
    { key, ready, arg, timeoutMs }
  );
}

const ROWS_SIGNATURE = `() => {
  const rows = document.querySelectorAll('${ROW}');
  return rows.length + ':' + (rows[0]?.id ?? '') + ':' + (rows[rows.length - 1]?.id ?? '');
}`;
const ROWS_CHANGED = `(before) => (${ROWS_SIGNATURE})() !== before`;
const REPO_FILTERS = 'section[aria-label="Repository filters"]';
const REPO_BUTTONS = `${REPO_FILTERS} button[aria-label^="Filter by "]`;

/** A budget check that treats a missing measurement as a miss. */
const under = (value, budget) => value !== null && value !== undefined && value < budget;

/** Collects GC pause durations from a Chrome trace while `fn` runs. */
async function traceGc(cdp, fn) {
  const events = [];
  const onData = ({ value }) => events.push(...value);
  cdp.on("Tracing.dataCollected", onData);
  await cdp.send("Tracing.start", {
    categories: "devtools.timeline,v8,disabled-by-default-v8.gc",
    transferMode: "ReportEvents",
  });
  await fn();
  const done = new Promise((resolve) => cdp.once("Tracing.tracingComplete", resolve));
  await cdp.send("Tracing.end");
  await done;
  cdp.off("Tracing.dataCollected", onData);
  return events
    .filter((e) => (e.name === "MajorGC" || e.name === "MinorGC") && typeof e.dur === "number")
    .map((e) => e.dur / 1000);
}

/**
 * Selects the first repository, then holds Shift and moves the pointer down
 * the other repository rows on screen, about one row every 50 ms. For each
 * row entered it measures the time from the pointer event to the painted
 * frame that shows the row's range preview. Clears the filter afterwards.
 */
async function shiftSweep(page) {
  // The repository list sits below the type, state and age filters.
  await page.evaluate((section) => document.querySelector(section)?.scrollIntoView({ block: "start" }), REPO_FILTERS);
  await pause(200);
  const anchor = page.locator(REPO_BUTTONS).first();
  const anchorId = await anchor.getAttribute("data-filter-id");
  await anchor.click();
  await page.waitForFunction(
    (id) => document.querySelector(`[data-repo-row="${CSS.escape(id)}"]`)?.getAttribute("aria-pressed") === "true",
    anchorId
  );
  await pause(500);
  await page.evaluate((section) => document.querySelector(section)?.scrollIntoView({ block: "start" }), REPO_FILTERS);
  await pause(200);
  const targets = await page.evaluate(
    ({ buttons, anchorId }) =>
      [...document.querySelectorAll(buttons)]
        .filter((b) => b.getAttribute("data-filter-id") !== anchorId)
        .map((b) => b.closest("[data-actions-row]").getBoundingClientRect())
        .filter((r) => r.top >= 0 && r.bottom <= window.innerHeight)
        .map((r) => ({ x: r.left + r.width / 2, y: r.top + r.height / 2 })),
    { buttons: REPO_BUTTONS, anchorId }
  );
  const box = await anchor.boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.evaluate(() => {
    const perf = window.__perf;
    perf.longTasks = [];
    perf.hovers = [];
    let last = null;
    const onOver = (event) => {
      const row = event.target.closest?.("[data-actions-row]");
      if (!row || row === last) return;
      last = row;
      const start = event.timeStamp;
      // Polled once per frame; the timeout scheduled from the frame that
      // shows the preview runs after that frame paints.
      const check = () => {
        if (row.dataset.preview) setTimeout(() => perf.hovers.push(performance.now() - start), 0);
        else if (performance.now() - start < 1_000) requestAnimationFrame(check);
      };
      requestAnimationFrame(check);
    };
    document.addEventListener("mouseover", onOver, true);
    perf.stopSweep = () => document.removeEventListener("mouseover", onOver, true);
  });
  await page.keyboard.down("Shift");
  for (const { x, y } of targets) {
    await page.mouse.move(x, y, { steps: 3 });
    await pause(50);
  }
  await pause(300);
  await page.keyboard.up("Shift");
  const result = await page.evaluate(() => {
    window.__perf.stopSweep();
    return { shown: window.__perf.hovers, longTasks: window.__perf.longTasks.length };
  });
  await page.mouse.move(5, 5);
  await clickUntil(page, {
    find: `() => document.querySelector('${REPO_FILTERS} button[aria-label="Show all repositories"]')`,
    snapshot: ROWS_SIGNATURE,
    ready: ROWS_CHANGED,
  });
  await pause(300);
  return { rows: targets.length, ...result };
}

// ---------------------------------------------------------------------------
// The profile

async function profile(page, cdp, baseUrl, payloads, scale) {
  const results = [];
  const record = (check, metric, value, budget, pass, unit = "ms") =>
    results.push({ check, metric, value, budget, pass, unit });

  // Cold load of the inbox in a fresh context, after a server warm-up.
  await page.goto(`${baseUrl}/`);
  await page.waitForSelector(ROW, { timeout: 60_000 });
  const cold = await page.evaluate(() => window.__perf.firstRowAt);
  record("SC-005", "cold inbox load (first row)", cold, "< 500 ms", under(cold, 500));
  const initialPayload = payloads.find((p) => p.url.includes("/api/notifications"))?.bytes ?? null;
  if (initialPayload !== null) {
    const budget = scale === "xlarge" ? 150 * 1024 : null;
    record(
      "SC-009",
      "initial /api/notifications payload",
      initialPayload,
      budget ? "< 150 KB" : "reported",
      budget ? initialPayload < budget : null,
      "bytes"
    );
  }
  await pause(1_000);

  // Page structure.
  const domNodes = await page.evaluate(() => document.getElementsByTagName("*").length);
  record("SC-006", "DOM elements on /", domNodes, "< 4,000", domNodes < 4_000, "count");
  const tooltips = await page.evaluate(countTooltips);
  record("SC-006", "TooltipProvider instances", tooltips.providers, "1", tooltips.providers === 1, "count");
  record("SC-006", "mounted Tooltip roots", tooltips.roots, "reported", null, "count");

  // An idle inbox.
  await page.evaluate(() => {
    window.__perf.longTasks = [];
  });
  const idleStart = await taskDurationMs(cdp);
  await pause(5_200);
  const idleTask = (await taskDurationMs(cdp)) - idleStart;
  const idleLong = await page.evaluate(() => window.__perf.longTasks.length);
  record("SC-001", "Long Tasks in 5.2 s idle", idleLong, "0", idleLong === 0, "count");
  record("SC-001", "TaskDuration in 5.2 s idle", idleTask, "< 50 ms", idleTask < 50);

  // Keyboard navigation and selection.
  await page.locator("body").click({ position: { x: 5, y: 5 } });
  const j = await pressPaced(page, "j", 20);
  const k = await pressPaced(page, "k", 20);
  const x = await pressPaced(page, "x", 20);
  for (const [key, values] of [["j", j], ["k", k], ["x", x]]) {
    const p95 = percentile(values, 95);
    record("SC-002", `${key} p95 (${values.length} presses)`, p95, "< 32 ms", under(p95, 32));
  }

  // Sidebar filters: narrow to one repository, then "Show all
  // repositories" to widen back to the whole inbox.
  await page.evaluate(() => {
    window.__perf.skeletonMounts = 0;
  });
  const filterMs = await clickUntil(page, {
    find: `() => document.querySelector('${REPO_BUTTONS}')`,
    snapshot: ROWS_SIGNATURE,
    ready: ROWS_CHANGED,
  });
  record("SC-003", "repository filter click", filterMs, "< 100 ms", under(filterMs, 100));
  await pause(300);
  const showAllMs = await clickUntil(page, {
    find: `() => document.querySelector('${REPO_FILTERS} button[aria-label="Show all repositories"]')`,
    snapshot: ROWS_SIGNATURE,
    ready: ROWS_CHANGED,
  });
  record("SC-003", '"Show all repositories"', showAllMs, "< 100 ms", under(showAllMs, 100));
  const flashes = await page.evaluate(() => window.__perf.skeletonMounts);
  record("SC-003", "<LoadingInbox /> mounts while filtering", flashes, "0", flashes === 0, "count");
  await pause(300);

  // Shift held while the pointer sweeps down the repository list. Each row
  // the pointer enters should show its range preview within a frame.
  const sweep = await shiftSweep(page);
  const sweepP95 = percentile(sweep.shown, 95);
  record(
    "SC-003",
    `Shift sweep, row preview shown (p95, ${sweep.shown.length} of ${sweep.rows} rows)`,
    sweepP95,
    "< 32 ms",
    under(sweepP95, 32) && sweep.shown.length === sweep.rows
  );
  record("SC-003", "Long Tasks during the Shift sweep", sweep.longTasks, "0", sweep.longTasks === 0, "count");

  // The preview drawer.
  await page.keyboard.press("Escape");
  await page.locator("body").click({ position: { x: 5, y: 5 } });
  await page.keyboard.press("j");
  await page.keyboard.press("Shift+D");
  const drawer = page.getByRole("dialog", { name: "Preview drawer" });
  await drawer.waitFor({ timeout: 10_000 });
  await page.waitForFunction(() => !document.querySelector('[aria-label="Loading thread"]'), null, {
    timeout: 15_000,
  });
  const steps = [];
  const drawerTitle = `document.querySelector('[aria-label="Preview drawer"] h2')?.textContent ?? ''`;
  for (let i = 0; i < 10; i += 1) {
    const before = await page.evaluate(`${drawerTitle}`);
    const stepMs = await keyUntil(
      page,
      "j",
      `(before) => (${drawerTitle}) !== before && !document.querySelector('[aria-label="Loading thread"]')`,
      before
    );
    if (stepMs !== null) steps.push(stepMs);
    await pause(250);
  }
  const stepP50 = percentile(steps, 50);
  record("SC-007", `drawer step to next item (p50, ${steps.length})`, stepP50, "< 50 ms on prefetch hit", under(stepP50, 50));
  await page.keyboard.press("Escape");
  await pause(300);

  // The drawer left open on a pull request with a markdown body and a
  // comment, then 10 s of reading. Nothing should run on a timer, so the
  // SC-001 idle budget holds at the same rate: 0 Long Tasks, under 100 ms.
  const prRow = await page.evaluate((row) => {
    const li = [...document.querySelectorAll(row)].find((el) =>
      [...el.querySelectorAll("span, div")].some((b) => b.children.length === 0 && b.textContent === "PR")
    );
    li?.focus();
    return li?.id ?? null;
  }, ROW);
  let drawerIdle = null;
  if (prRow) {
    await page.keyboard.press("Enter");
    await drawer.waitFor({ timeout: 10_000 });
    drawerIdle = await page
      .waitForFunction(
        () => {
          const panel = document.querySelector('[aria-label="Preview drawer"]');
          return (
            !!panel &&
            !panel.querySelector('[aria-label="Loading thread"]') &&
            [...panel.querySelectorAll("p")].some((p) => p.textContent === "1 comment") &&
            !!panel.querySelector("li") &&
            !!panel.querySelector("code")
          );
        },
        null,
        { timeout: 15_000 }
      )
      .then(() => true)
      .catch(() => null);
  }
  if (drawerIdle) {
    await pause(1_000);
    await page.evaluate(() => {
      window.__perf.longTasks = [];
    });
    const drawerStart = await taskDurationMs(cdp);
    await pause(10_000);
    const drawerTask = (await taskDurationMs(cdp)) - drawerStart;
    const drawerLong = await page.evaluate(() => window.__perf.longTasks.length);
    record("SC-001", "Long Tasks in 10 s idle, drawer open on a PR", drawerLong, "0", drawerLong === 0, "count");
    record("SC-001", "TaskDuration in 10 s idle, drawer open on a PR", drawerTask, "< 100 ms", drawerTask < 100);
  } else {
    const why = prRow ? "the PR preview never showed its body and comment" : "no PR row on screen";
    record("SC-001", `10 s idle with the drawer open (${why})`, null, "measured", false, "count");
  }
  await page.keyboard.press("Escape");
  await pause(300);

  // Route transitions through the app shell.
  const routes = [
    ["/settings", `() => [...document.querySelectorAll('h1')].some((h) => h.textContent === 'Settings')`],
    ["/", `() => !!document.querySelector('${ROW}')`],
    ["/repos", `() => [...document.querySelectorAll('h1')].some((h) => h.textContent === 'Repositories')`],
    ["/rate-limits", `() => [...document.querySelectorAll('h1')].some((h) => h.textContent === 'GitHub rate limits')`],
    ["/", `() => !!document.querySelector('${ROW}')`],
  ];
  let from = "/";
  for (const [href, ready] of routes) {
    const ms = await clickUntil(page, { find: `() => document.querySelector('a[href="${href}"]')`, ready });
    record("SC-005", `route ${from} -> ${href}`, ms, "< 150 ms", under(ms, 150));
    from = href;
    await pause(400);
  }

  // 200 keyboard actions, with GC pauses traced and the heap sampled.
  await page.locator("body").click({ position: { x: 5, y: 5 } });
  const heapBefore = await heapUsed(cdp);
  const gcPauses = await traceGc(cdp, async () => {
    for (let i = 0; i < 200; i += 1) {
      await page.keyboard.press(i % 20 < 10 ? "j" : "k");
      if (i % 10 === 9) await page.keyboard.press("x");
      await pause(30);
    }
  });
  const heapAfter = await heapUsed(cdp);
  const maxGc = gcPauses.length ? Math.max(...gcPauses) : 0;
  record("SC-006", "longest GC pause over 200 actions", maxGc, "< 100 ms", maxGc < 100);
  record("SC-006", "JS heap growth over 200 actions", heapAfter - heapBefore, "reported", null, "bytes");
  await page.keyboard.press("Escape");

  // Mark done, against a stand-in that answers thread writes slowly.
  const feedback = [];
  const settle = [];
  for (let i = 0; i < 10; i += 1) {
    await page.locator("body").click({ position: { x: 5, y: 5 } });
    await page.keyboard.press("j");
    // The row takes focus on the next animation frame.
    const focused = await page
      .waitForFunction(
        () => document.activeElement?.closest?.('li[id^="notification-"]')?.id ?? null,
        null,
        { timeout: 2_000 }
      )
      .then((handle) => handle.jsonValue())
      .catch(() => null);
    if (!focused) {
      const where = await page.evaluate(() => {
        const el = document.activeElement;
        return el ? `${el.tagName.toLowerCase()} ${el.getAttribute("aria-label") ?? el.id ?? ""}`.trim() : "nothing";
      });
      console.warn(`mark done: no row took focus after j (focus on ${where})`);
      break;
    }
    const settled = page
      .waitForResponse((res) => res.url().includes("/api/notifications/bulk"), { timeout: 30_000 })
      .then(() => performance.now())
      .catch(() => null);
    const started = performance.now();
    const shown = await keyUntil(page, "d", "(id) => !document.getElementById(id)", focused);
    if (shown !== null) feedback.push(shown);
    const settledAt = await settled;
    if (settledAt !== null) settle.push(settledAt - started);
    await pause(300);
  }
  const feedbackP95 = percentile(feedback, 95);
  const settleP95 = percentile(settle, 95);
  record("SC-004", `d mark done, row gone (p95, ${feedback.length})`, feedbackP95, "< 50 ms", under(feedbackP95, 50));
  record("SC-004", `d mark done, request settled (p95, ${settle.length})`, settleP95, "< 100 ms", under(settleP95, 100));

  return results;
}

function format(value, unit) {
  if (value === null || value === undefined) return "-";
  if (unit === "bytes") return value >= 1024 * 1024 ? `${(value / 1024 / 1024).toFixed(2)} MB` : `${(value / 1024).toFixed(1)} KB`;
  if (unit === "count") return String(value);
  return `${value.toFixed(1)} ms`;
}

function table(results) {
  const rows = results.map((r) => [
    r.check,
    r.metric,
    format(r.value, r.unit),
    r.budget,
    r.pass === null ? "" : r.pass ? "pass" : "FAIL",
  ]);
  const header = ["check", "metric", "value", "budget", ""];
  const widths = header.map((h, i) => Math.max(h.length, ...rows.map((row) => row[i].length)));
  const line = (cells) => cells.map((c, i) => c.padEnd(widths[i])).join("  ").trimEnd();
  return [line(header), line(widths.map((w) => "-".repeat(w))), ...rows.map(line)].join("\n");
}

// ---------------------------------------------------------------------------

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (!existsSync(join(ROOT, ".next", "BUILD_ID"))) {
    throw new Error("no production build: run `make build` first");
  }
  const scratch = join(realpathSync(tmpdir()), "ghn-perf");
  mkdirSync(scratch, { recursive: true });
  const dbPath = join(scratch, `profile-${options.scale}-${process.pid}.db`);
  const log = (message) => {
    if (!options.json) console.error(message);
  };

  log(`seeding the ${options.scale} dataset`);
  execFileSync("bun", ["run", "scripts/perf/seed-synthetic.ts", "--scale", options.scale, "--out", dbPath], {
    cwd: ROOT,
    stdio: "pipe",
  });

  const [appPort, standInPort] = [await freePort(), await freePort()];
  const standInUrl = `http://127.0.0.1:${standInPort}`;
  const baseUrl = `http://127.0.0.1:${appPort}`;
  let browser;
  try {
    const standIn = start(
      "bun",
      [
        "run",
        "scripts/perf/stand-in.ts",
        "--scale",
        options.scale,
        "--port",
        String(standInPort),
        "--token",
        TOKEN,
        "--delay-ms",
        String(options.standinDelay),
      ],
      { TZ: "UTC" }
    );
    await waitForUrl(`${standInUrl}/health`, standIn);
    const server = start("bun", ["--bun", "next", "start", "-p", String(appPort)], {
      PORT: String(appPort),
      GHN_DB_PATH: dbPath,
      GHN_NOW: PERF_NOW,
      GHN_TOKEN: TOKEN,
      GHN_API_BASE: standInUrl,
      GHN_RELEASES_API_BASE: standInUrl,
      GHN_DISABLE_UPDATE_CHECK: "1",
      TZ: "UTC",
    });
    log(`starting the production server on ${baseUrl}`);
    await waitForUrl(`${baseUrl}/api/connection`, server, 120_000);
    // Warm the server so the cold load measures the browser, not the first
    // request's module loading.
    await fetch(`${baseUrl}/`);
    await fetch(`${baseUrl}/api/notifications`);

    browser = await chromium.launch({ headless: !options.headed });
    const context = await browser.newContext({
      viewport: { width: 1440, height: 900 },
      locale: "en-US",
      timezoneId: "UTC",
    });
    await context.addInitScript(instrument);
    const page = await context.newPage();
    const payloads = [];
    page.on("response", async (res) => {
      if (!res.url().includes("/api/notifications") || res.request().method() !== "GET") return;
      try {
        payloads.push({ url: res.url(), bytes: (await res.body()).length });
      } catch {
        // A navigation can discard the body.
      }
    });
    const cdp = await context.newCDPSession(page);
    await cdp.send("Performance.enable");

    log("profiling");
    const results = await profile(page, cdp, baseUrl, payloads, options.scale);
    if (options.json) {
      console.log(JSON.stringify({ scale: options.scale, standinDelayMs: options.standinDelay, results }, null, 2));
    } else {
      console.log(`\n${options.scale} scale, stand-in write latency ${options.standinDelay} ms\n`);
      console.log(table(results));
    }
    const failed = results.filter((r) => r.pass === false).length;
    if (!options.json) console.log(`\n${failed} of ${results.filter((r) => r.pass !== null).length} budgets missed`);
    return options.strict && failed > 0 ? 1 : 0;
  } finally {
    await browser?.close();
    stopAll();
    for (const suffix of ["", "-wal", "-shm"]) rmSync(`${dbPath}${suffix}`, { force: true });
  }
}

main().then(
  (code) => process.exit(code),
  (error) => {
    console.error(`perf:ui: ${error instanceof Error ? error.message : String(error)}`);
    stopAll();
    process.exit(1);
  }
);
