/**
 * SQLite and API micro-benchmark for the performance harness.
 *
 * Usage: bun run scripts/perf/bench-sqlite.ts [--sizes 500,2500,10000] [--json]
 *
 * Measures, at each size, against an isolated database under the system
 * temp directory:
 *
 *   upsert insert   a first sync writing every thread into an empty inbox
 *   upsert update   a second sync touching every thread again
 *   insert lock     how long the first sync holds the write lock: the
 *   update lock     time inside its write transactions, which is all the
 *                   time other writers wait (readers never wait in WAL)
 *   inbox GET       the median time of `GET /api/notifications`, and its
 *                   JSON payload size
 *   drain           draining a queue of "done" intents against a remote
 *                   that answers instantly
 *   muted rows      rows left after muting the same subject twice (1 is
 *                   correct, 2 means the duplicate slipped through)
 *   busy errors     writes that fail with SQLITE_BUSY while another
 *                   connection holds the write lock for 300 ms
 *
 * Nothing contacts GitHub: subject lookups and remote writes are answered
 * in-process. The real inbox database is never opened.
 */
import { count } from "drizzle-orm";
import {
  mutedSubjects,
  notifications,
  repositories,
  syncState,
  writebackQueue,
} from "@/db/schema";
import type { Db } from "@/db/client";
import type { GhThread, SubjectSnapshot } from "@/lib/github";
import { drainQueue, enqueueWritebacks } from "@/lib/queue";
import { upsertThreads, writeSyncState } from "@/lib/sync";
import {
  assertScratchPath,
  buildSyntheticDataset,
  perfScratchDir,
  PERF_NOW,
  seedSynthetic,
  syntheticSubjectPath,
  type ScaleSpec,
  type SyntheticItem,
} from "./seed-synthetic";

export interface BenchResult {
  size: number;
  upserted: number;
  updated: number;
  upsertInsertMs: number;
  upsertUpdateMs: number;
  /** Time inside write transactions, which is what blocks other writers. */
  upsertInsertLockMs: number;
  upsertUpdateLockMs: number;
  inboxItems: number;
  inboxMs: number;
  inboxBytes: number;
  drained: number;
  drainMs: number;
  mutedRows: number;
  /** Only measured by the command-line run, which owns a second process. */
  busyErrors: number | null;
  busyMaxWaitMs: number | null;
}

const INBOX_RUNS = 5;
const STAND_IN_API = "http://127.0.0.1:9";

/** The shape every size shares: 85% in the main flow, up to 200 repositories. */
export function benchSpec(size: number): ScaleSpec {
  return { notifications: size, mainFlow: Math.round(size * 0.85), repos: Math.min(200, size) };
}

export function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1]! + sorted[mid]!) / 2 : sorted[mid]!;
}

function toThread(item: SyntheticItem, updatedAt: number): GhThread {
  const path = syntheticSubjectPath(item);
  return {
    id: item.id,
    unread: !item.isRead,
    reason: item.reason,
    updatedAt,
    subjectTitle: item.subject,
    subjectType: item.subjectType,
    subjectApiUrl: path ? `${STAND_IN_API}${path}` : "",
    repoFullName: item.repoFullName,
    repoOwnerLogin: item.repoFullName.split("/")[0] ?? "",
    repoHtmlUrl: `https://github.com/${item.repoFullName}`,
    threadUrl: `${STAND_IN_API}/notifications/threads/${item.id}`,
  };
}

async function clearTables(db: Db): Promise<void> {
  await db.delete(writebackQueue);
  await db.delete(mutedSubjects);
  await db.delete(notifications);
  await db.delete(repositories);
  await db.delete(syncState);
}

async function timed<T>(fn: () => Promise<T>): Promise<{ ms: number; value: T }> {
  const start = performance.now();
  const value = await fn();
  return { ms: performance.now() - start, value };
}

/**
 * Runs `fn` and adds up the time spent inside `db.transaction`, which is
 * how long `fn` held the write lock.
 */
async function lockHeld<T>(db: Db, fn: () => Promise<T>): Promise<{ ms: number; value: T }> {
  const original = db.transaction;
  let held = 0;
  const timedTransaction = function (this: Db, ...args: Parameters<Db["transaction"]>) {
    const start = performance.now();
    try {
      return original.apply(this, args);
    } finally {
      held += performance.now() - start;
    }
  };
  Object.defineProperty(db, "transaction", { value: timedTransaction, configurable: true });
  try {
    const value = await fn();
    return { ms: held, value };
  } finally {
    delete (db as { transaction?: unknown }).transaction;
  }
}

/** Runs every in-process phase at one size. */
export async function benchSize(db: Db, size: number): Promise<BenchResult> {
  const dataset = buildSyntheticDataset(benchSpec(size), PERF_NOW);
  const byId = new Map(dataset.items.map((item) => [item.id, item]));
  const resolve = async (thread: GhThread): Promise<SubjectSnapshot> => {
    const item = byId.get(thread.id);
    return {
      ok: true,
      url: item?.sourceUrl ?? "",
      state: item?.subjectState ?? null,
      merged: item?.prMerged ?? null,
    };
  };

  // A first sync into an empty inbox, then a second one that touches every
  // thread again.
  await clearTables(db);
  const first = dataset.items.map((item) => toThread(item, item.createdAt));
  const insertLock = await lockHeld(db, () =>
    timed(() => upsertThreads(db, first, "acme", PERF_NOW, resolve))
  );
  const insert = insertLock.value;
  const second = dataset.items.map((item) => toThread(item, item.createdAt + 60_000));
  const updateLock = await lockHeld(db, () =>
    timed(() => upsertThreads(db, second, "acme", PERF_NOW, resolve))
  );
  const update = updateLock.value;

  // The inbox read, against the seeded shape the browser profile uses.
  await clearTables(db);
  await seedSynthetic(db, dataset);
  const { GET } = await import("@/app/api/notifications/route");
  const readInbox = async () => {
    const res = await GET(new Request("http://localhost/api/notifications"));
    return res.text();
  };
  await readInbox();
  const inboxTimes: number[] = [];
  let body = "";
  for (let run = 0; run < INBOX_RUNS; run += 1) {
    const { ms, value } = await timed(readInbox);
    inboxTimes.push(ms);
    body = value;
  }
  const inbox = JSON.parse(body) as { mainFlow: unknown[] };

  // Draining queued intents, with the remote answering instantly so the
  // measurement is the local bookkeeping alone.
  const ids = dataset.items.map((item) => item.id);
  await enqueueWritebacks(db, ids, "done", null, PERF_NOW);
  const drain = await timed(() => drainQueue(db, async () => ({ ok: true }), 8));

  // The bulk route's mute, twice for the same subject.
  const sample = dataset.items[0]!;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    await db
      .insert(mutedSubjects)
      .values({ repositoryId: sample.repositoryId, subject: sample.subject })
      .onConflictDoNothing();
  }
  const [muted] = await db.select({ n: count() }).from(mutedSubjects);

  return {
    size,
    upserted: insert.value.upserted,
    updated: update.value.upserted,
    upsertInsertMs: insert.ms,
    upsertUpdateMs: update.ms,
    upsertInsertLockMs: insertLock.ms,
    upsertUpdateLockMs: updateLock.ms,
    inboxItems: inbox.mainFlow.length,
    inboxMs: median(inboxTimes),
    inboxBytes: Buffer.byteLength(body),
    drained: drain.value.processed,
    drainMs: drain.ms,
    mutedRows: muted?.n ?? 0,
    busyErrors: null,
    busyMaxWaitMs: null,
  };
}

const LOCK_HOLD_MS = 300;
const CONTENDED_WRITES = 20;

/**
 * Writes through the application's own connection while a second process
 * holds the write lock. With no busy timeout every write fails at once;
 * with one, the first write waits for the lock and the rest go through.
 */
async function benchContention(
  db: Db,
  path: string
): Promise<{ busyErrors: number; busyMaxWaitMs: number }> {
  const holder = Bun.spawn(
    [
      process.execPath,
      "-e",
      [
        'const { Database } = require("bun:sqlite");',
        `const db = new Database(${JSON.stringify(path)});`,
        'db.exec("BEGIN IMMEDIATE");',
        'console.log("locked");',
        `Bun.sleepSync(${LOCK_HOLD_MS});`,
        'db.exec("COMMIT");',
        "db.close();",
      ].join(" "),
    ],
    { stdout: "pipe", stderr: "inherit" }
  );
  const reader = holder.stdout.getReader();
  let output = "";
  while (!output.includes("locked")) {
    const chunk = await reader.read();
    if (chunk.done) throw new Error("the lock holder exited before taking the lock");
    output += new TextDecoder().decode(chunk.value);
  }
  let busyErrors = 0;
  let busyMaxWaitMs = 0;
  for (let attempt = 0; attempt < CONTENDED_WRITES; attempt += 1) {
    const start = performance.now();
    try {
      await writeSyncState(db, "benchContention", String(attempt));
    } catch (error) {
      if (!/SQLITE_BUSY|database is locked/i.test(String(error))) throw error;
      busyErrors += 1;
    }
    busyMaxWaitMs = Math.max(busyMaxWaitMs, performance.now() - start);
  }
  await holder.exited;
  return { busyErrors, busyMaxWaitMs };
}

function formatMs(ms: number | null): string {
  return ms === null ? "-" : `${ms.toFixed(1)} ms`;
}

function formatBytes(bytes: number): string {
  return bytes >= 1024 * 1024
    ? `${(bytes / 1024 / 1024).toFixed(2)} MB`
    : `${(bytes / 1024).toFixed(1)} KB`;
}

export function formatTable(results: BenchResult[]): string {
  const header = [
    "size",
    "upsert insert",
    "upsert update",
    "insert lock",
    "update lock",
    "inbox GET",
    "inbox JSON",
    "drain",
    "muted rows",
    "busy errors",
  ];
  const rows = results.map((r) => [
    String(r.size),
    formatMs(r.upsertInsertMs),
    formatMs(r.upsertUpdateMs),
    formatMs(r.upsertInsertLockMs),
    formatMs(r.upsertUpdateLockMs),
    formatMs(r.inboxMs),
    formatBytes(r.inboxBytes),
    `${formatMs(r.drainMs)} (${r.drained})`,
    String(r.mutedRows),
    r.busyErrors === null ? "-" : `${r.busyErrors}/${CONTENDED_WRITES}`,
  ]);
  const widths = header.map((h, i) => Math.max(h.length, ...rows.map((row) => row[i]!.length)));
  const line = (cells: string[]) => cells.map((c, i) => c.padEnd(widths[i]!)).join("  ").trimEnd();
  return [line(header), line(widths.map((w) => "-".repeat(w))), ...rows.map(line)].join("\n") + "\n";
}

export function parseBenchArgs(argv: string[]): { sizes: number[]; json: boolean } {
  let sizes = [500, 2_500, 10_000];
  let json = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--json") {
      json = true;
    } else if (arg === "--sizes" || arg.startsWith("--sizes=")) {
      const value = arg.includes("=") ? arg.slice("--sizes=".length) : argv[(i += 1)];
      sizes = (value ?? "").split(",").map((part) => Number(part.trim()));
      if (sizes.some((n) => !Number.isInteger(n) || n < 1)) {
        throw new Error(`invalid size list: ${value ?? ""}`);
      }
    } else {
      throw new Error(`unknown option: ${arg}`);
    }
  }
  return { sizes, json };
}

if (import.meta.main) {
  const { sizes, json } = parseBenchArgs(process.argv.slice(2));
  const path = assertScratchPath(`${perfScratchDir()}/bench-${process.pid}.db`);
  // The application's client reads these once, on first import.
  process.env.GHN_DB_PATH = path;
  process.env.GHN_NOW = new Date(PERF_NOW).toISOString();
  process.env.GHN_TOKEN = "";
  const { db } = await import("@/db/client");
  const results: BenchResult[] = [];
  try {
    for (const size of sizes) {
      const result = await benchSize(db, size);
      const contention = await benchContention(db, path);
      results.push({ ...result, ...contention });
      if (!json) console.error(`measured ${size} rows`);
    }
  } finally {
    const { rmSync } = await import("node:fs");
    for (const suffix of ["", "-wal", "-shm"]) rmSync(`${path}${suffix}`, { force: true });
  }
  process.stdout.write(json ? `${JSON.stringify(results, null, 2)}\n` : formatTable(results));
}
