import { describe, expect, test, beforeEach, afterEach } from "vitest";
import { serve } from "../support/http-stub";
import { eq } from "drizzle-orm";
import * as schema from "@/db/schema";
import { db } from "../support/db-client.node";
import { enqueueWriteback } from "@/lib/queue";
import { backgroundDrainsSettled } from "@/lib/background-drain";

process.env.GH_TOKEN = "test-token";

const { POST } = await import("@/app/api/notifications/bulk/route");

let ignoredThreads: string[];
let stopApi: (() => void) | null = null;

async function stubSubscriptionApi(): Promise<void> {
  ignoredThreads = [];
  const server = await serve((req) => {
    const url = new URL(req.url);
    if (req.method === "PUT" && url.pathname.endsWith("/subscription")) {
      const parts = url.pathname.split("/");
      ignoredThreads.push(parts[parts.length - 2] ?? "");
      return Response.json({ ignored: true });
    }
    return new Response("unexpected call", { status: 500 });
  });
  process.env.GHN_API_BASE = server.url;
  stopApi = () => {
    delete process.env.GHN_API_BASE;
    void server.stop(true);
    stopApi = null;
  };
}

async function seedSameSubjectPair(): Promise<void> {
  await db.delete(schema.writebackQueue);
  await db.delete(schema.mutedSubjects);
  await db.delete(schema.notifications);
  await db.delete(schema.repositories);
  await db.insert(schema.repositories).values({
    id: "acme-web",
    fullName: "acme/web",
    ownership: "owned",
    rhythm: "immediate",
    createdAt: 1792000000000,
  });
  for (const id of ["1001", "1002"]) {
    await db.insert(schema.notifications).values({
      id,
      repositoryId: "acme-web",
      subject: "CI failed on main",
      reason: "subscribed",
      createdAt: 1792000000000,
      sourceUrl: "https://github.com/acme/web/pull/12",
    });
  }
}

describe("bulk local-first write-back", () => {
  beforeEach(async () => {
    stopApi?.();
    const server = await serve((req) => {
      const url = new URL(req.url);
      if (
        (req.method === "DELETE" || req.method === "PATCH") &&
        url.pathname.startsWith("/notifications/threads/")
      ) {
        return new Response("boom", { status: 500 });
      }
      return new Response("unexpected call", { status: 500 });
    });
    process.env.GHN_API_BASE = server.url;
    stopApi = () => {
      delete process.env.GHN_API_BASE;
      void server.stop(true);
      stopApi = null;
    };
    await db.delete(schema.writebackQueue);
    await db.delete(schema.mutedSubjects);
    await db.delete(schema.notifications);
    await db.delete(schema.repositories);
    await db.insert(schema.repositories).values({
      id: "acme-web",
      fullName: "acme/web",
      ownership: "owned",
      rhythm: "immediate",
      createdAt: 1792000000000,
    });
    await db.insert(schema.notifications).values({
      id: "9001",
      repositoryId: "acme-web",
      subject: "Fix flaky login",
      reason: "subscribed",
      createdAt: 1792000000000,
      githubUpdatedAt: 1792000000000,
      isRead: 0,
      isDone: 0,
      localUnread: 0,
      sourceUrl: "https://github.com/acme/web/pull/12",
    });
  });

  afterEach(async () => {
    await backgroundDrainsSettled();
    stopApi?.();
  });

  test("done stays hidden locally when the remote call fails", async () => {
    const res = await POST(
      new Request("http://localhost/api/notifications/bulk", {
        method: "POST",
        body: JSON.stringify({ ids: ["9001"], action: "done" }),
      })
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      updated: 1,
      action: "done",
      remote: "background",
      queued: 1,
    });
    await backgroundDrainsSettled();
    const rows = await db
      .select()
      .from(schema.notifications)
      .where(eq(schema.notifications.id, "9001"));
    expect(rows[0]?.isDone).toBe(1);
    // The refused push stays queued with its failure for the next retry.
    const queued = await db.select().from(schema.writebackQueue);
    expect(queued).toHaveLength(1);
    expect(queued[0]?.attempts).toBeGreaterThan(0);
    expect(queued[0]?.lastError).toBeTruthy();
  });

  test("read stays marked locally when the remote call fails", async () => {
    const res = await POST(
      new Request("http://localhost/api/notifications/bulk", {
        method: "POST",
        body: JSON.stringify({ ids: ["9001"], action: "read" }),
      })
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      updated: 1,
      action: "read",
      remote: "background",
      queued: 1,
    });
    await backgroundDrainsSettled();
    expect(await db.select().from(schema.writebackQueue)).toHaveLength(1);
    const rows = await db
      .select()
      .from(schema.notifications)
      .where(eq(schema.notifications.id, "9001"));
    expect(rows[0]?.isRead).toBe(1);
  });

  test("unread cancels superseded queued retries", async () => {
    await enqueueWriteback(db, "9001", "done", "network", 1792000000000);
    const res = await POST(
      new Request("http://localhost/api/notifications/bulk", {
        method: "POST",
        body: JSON.stringify({ ids: ["9001"], action: "unread" }),
      })
    );
    expect(res.status).toBe(200);
    const rows = await db
      .select()
      .from(schema.notifications)
      .where(eq(schema.notifications.id, "9001"));
    expect(rows[0]?.isDone).toBe(0);
    expect(rows[0]?.localUnread).toBe(1);
    expect(await db.select().from(schema.writebackQueue)).toHaveLength(0);
  });
});
describe("bulk unsubscribe with shared repository and subject", () => {
  beforeEach(async () => {
    await stubSubscriptionApi();
    await seedSameSubjectPair();
  });

  afterEach(async () => {
    await backgroundDrainsSettled();
    stopApi?.();
  });

  test("ignores every selected thread, not one per pair", async () => {
    const res = await POST(
      new Request("http://localhost/api/notifications/bulk", {
        method: "POST",
        body: JSON.stringify({ ids: ["1001", "1002"], action: "unsubscribe" }),
      })
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      updated: 2,
      action: "unsubscribe",
      remote: "background",
      queued: 2,
    });
    await backgroundDrainsSettled();
    expect([...ignoredThreads].sort()).toEqual(["1001", "1002"]);
    expect(await db.select().from(schema.writebackQueue)).toHaveLength(0);

    const muted = await db.select().from(schema.mutedSubjects);
    expect(muted).toHaveLength(1);

    for (const id of ["1001", "1002"]) {
      const rows = await db
        .select()
        .from(schema.notifications)
        .where(eq(schema.notifications.id, id));
      expect(rows[0]?.isDone).toBe(1);
    }
  });
});
