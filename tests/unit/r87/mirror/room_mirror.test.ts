import { describe, expect, it } from "vitest";
import type { RoomEvent } from "../../../../src/agents/types";
import { createRoomMirror } from "../../../../src/cloud/room_mirror";
import { CLOUD_LIMITS, cloudPaths } from "../../../../src/cloud/types";
import type { FirestoreRoomPort, RoomFloor, RoomMirror } from "../../../../src/cloud/types";

const PREFER: RoomFloor = "PREFER_ON_DEVICE";
const PRIVATE: RoomFloor = "ONLY_ON_DEVICE";
const SHARE = "A".repeat(20);

type Write = { path: string; data: Record<string, unknown> };

class FakeClock {
  nowValue = 1_700_000_000_000;
  delays: number[] = [];
  private seq = 0;
  private timers = new Map<number, { fn: () => void; at: number }>();
  now(): number { return this.nowValue; }
  setTimeout(fn: () => void, ms: number): unknown {
    this.delays.push(ms);
    const id = ++this.seq;
    this.timers.set(id, { fn, at: this.nowValue + ms });
    return id;
  }
  clearTimeout(id: unknown): void { this.timers.delete(id as number); }
  advance(ms: number): void {
    const target = this.nowValue + ms;
    for (;;) {
      let nextId = -1;
      let nextAt = Infinity;
      for (const [id, t] of this.timers) {
        if (t.at <= target && t.at < nextAt) { nextAt = t.at; nextId = id; }
      }
      if (nextId === -1) break;
      const timer = this.timers.get(nextId);
      if (!timer) break;
      this.timers.delete(nextId);
      this.nowValue = timer.at;
      timer.fn();
    }
    this.nowValue = target;
  }
  pending(): number { return this.timers.size; }
}

class FakePort implements FirestoreRoomPort {
  docs = new Map<string, Record<string, unknown>>();
  commits: Write[][] = [];
  attempts = 0;
  getDocCalls: string[] = [];
  failNext = 0;
  failError: unknown = new Error("unavailable");
  commit(writes: ReadonlyArray<Write>): Promise<void> {
    this.attempts += 1;
    if (this.failNext > 0) { this.failNext -= 1; return Promise.reject(this.failError); }
    const applied = writes.map((w) => ({ path: w.path, data: { ...w.data } }));
    for (const w of applied) this.docs.set(w.path, w.data);
    this.commits.push(applied);
    return Promise.resolve();
  }
  listenOrdered(): () => void { return () => undefined; }
  listenDocs(): () => void { return () => undefined; }
  getDoc(path: string): Promise<Record<string, unknown> | null> {
    this.getDocCalls.push(path);
    return Promise.resolve(this.docs.get(path) ?? null);
  }
  allWrites(): Write[] { return this.commits.flat(); }
  eventWrites(prefix: string): Write[] { return this.allWrites().filter((w) => w.path.startsWith(prefix)); }
}

function ev(id: string, lamport: number, patch: Record<string, unknown> = {}): RoomEvent {
  return {
    id, lamport, ts: 1_700_000_000_000 + lamport, room: "room-a",
    agent: "worker", act: "step", text: `text-${id}`, ...patch,
  } as unknown as RoomEvent;
}

async function settle(rounds = 30): Promise<void> {
  for (let i = 0; i < rounds; i += 1) await Promise.resolve();
}

function make(): { port: FakePort; clock: FakeClock; mirror: RoomMirror } {
  const port = new FakePort();
  const clock = new FakeClock();
  const mirror = createRoomMirror({ port, clock });
  return { port, clock, mirror };
}

async function signedIn(): Promise<{ port: FakePort; clock: FakeClock; mirror: RoomMirror }> {
  const ctx = make();
  ctx.mirror.setUid("u1");
  await settle();
  return ctx;
}

function permDenied(): Error {
  const err = new Error("permission-denied") as Error & { code?: string };
  err.code = "permission-denied";
  return err;
}

describe("push and flush", () => {
  it("skips a private floor without writing", async () => {
    const { port, mirror } = await signedIn();
    mirror.push(ev("e1", 1), PRIVATE);
    await mirror.flush();
    expect(port.commits).toEqual([]);
    expect(mirror.stats()).toMatchObject({ skippedPrivate: 1, queued: 0, written: 0, dropped: 0 });
  });

  it("drops an event sanitize rejects", async () => {
    const { port, mirror } = await signedIn();
    mirror.push(ev("bad id!", 1), PREFER);
    await mirror.flush();
    expect(port.allWrites().filter((w) => w.path.includes("/events/"))).toEqual([]);
    expect(mirror.stats().dropped).toBe(1);
  });

  it("writes a sanitized event doc at the room events path", async () => {
    const { port, mirror } = await signedIn();
    mirror.push(ev("e1", 3, { evidence: [{ path: "src/secret.ts", sha256: "a".repeat(64) }] }), PREFER);
    await mirror.flush();
    const path = `${cloudPaths.roomEvents("u1", "room-a")}/e1`;
    const doc = port.docs.get(path);
    expect(doc).toMatchObject({ id: "e1", lamport: 3, room: "room-a", evidence_count: 1 });
    expect(JSON.stringify(doc)).not.toContain("src/secret.ts");
    expect(mirror.stats()).toMatchObject({ written: 1, queued: 0 });
  });

  it("never throws on garbage input", async () => {
    const { mirror } = await signedIn();
    expect(() => mirror.push(null as unknown as RoomEvent, PREFER)).not.toThrow();
    expect(() => mirror.push(undefined as unknown as RoomEvent, PREFER)).not.toThrow();
    expect(() => mirror.push(ev("e1", 1), undefined as unknown as RoomFloor)).not.toThrow();
    await mirror.flush();
  });

  it("deduplicates an id already queued", async () => {
    const { port, mirror } = await signedIn();
    mirror.push(ev("e1", 1), PREFER);
    mirror.push(ev("e1", 1), PREFER);
    expect(mirror.stats().queued).toBe(1);
    await mirror.flush();
    expect(port.eventWrites(cloudPaths.roomEvents("u1", "room-a"))).toHaveLength(1);
    expect(mirror.stats().dropped).toBe(0);
  });

  it("deduplicates an id already written", async () => {
    const { port, mirror } = await signedIn();
    mirror.push(ev("e1", 1), PREFER);
    await mirror.flush();
    mirror.push(ev("e1", 1), PREFER);
    await mirror.flush();
    expect(port.eventWrites(cloudPaths.roomEvents("u1", "room-a"))).toHaveLength(1);
    expect(mirror.stats().written).toBe(1);
  });

  it("writes events ordered by lamport", async () => {
    const { port, mirror } = await signedIn();
    mirror.push(ev("e3", 3), PREFER);
    mirror.push(ev("e1", 1), PREFER);
    mirror.push(ev("e2", 2), PREFER);
    await mirror.flush();
    const ids = port.eventWrites(cloudPaths.roomEvents("u1", "room-a")).map((w) => w.data["id"]);
    expect(ids).toEqual(["e1", "e2", "e3"]);
  });

  it("debounces the flush by flushMs", async () => {
    const { port, clock, mirror } = await signedIn();
    mirror.push(ev("e1", 1), PREFER);
    await settle();
    expect(port.commits).toEqual([]);
    clock.advance(CLOUD_LIMITS.flushMs - 1);
    await settle();
    expect(port.commits).toEqual([]);
    clock.advance(1);
    await settle();
    expect(port.eventWrites(cloudPaths.roomEvents("u1", "room-a"))).toHaveLength(1);
  });

  it("resets the debounce on a later push", async () => {
    const { port, clock, mirror } = await signedIn();
    mirror.push(ev("e1", 1), PREFER);
    clock.advance(400);
    mirror.push(ev("e2", 2), PREFER);
    clock.advance(400);
    await settle();
    expect(port.commits).toEqual([]);
    clock.advance(350);
    await settle();
    expect(port.eventWrites(cloudPaths.roomEvents("u1", "room-a"))).toHaveLength(2);
  });

  it("manual flush writes without waiting for the debounce", async () => {
    const { port, mirror } = await signedIn();
    mirror.push(ev("e1", 1), PREFER);
    await mirror.flush();
    expect(port.eventWrites(cloudPaths.roomEvents("u1", "room-a"))).toHaveLength(1);
  });

  it("bounds the queue and drops the oldest beyond queueMax", async () => {
    const { mirror } = make();
    const total = CLOUD_LIMITS.queueMax + 5;
    for (let i = 0; i < total; i += 1) mirror.push(ev(`e${i}`, i), PREFER);
    expect(mirror.stats().queued).toBe(CLOUD_LIMITS.queueMax);
    expect(mirror.stats().dropped).toBe(5);
    mirror.setUid("u1");
    await mirror.flush();
    expect(mirror.stats().written).toBe(CLOUD_LIMITS.queueMax);
  });

  it("splits writes into commits of at most batchMax", async () => {
    const { port, mirror } = await signedIn();
    for (let i = 0; i < 105; i += 1) mirror.push(ev(`e${i}`, i), PREFER);
    await mirror.flush();
    for (const commit of port.commits) expect(commit.length).toBeLessThanOrEqual(CLOUD_LIMITS.batchMax);
    expect(port.eventWrites(cloudPaths.roomEvents("u1", "room-a"))).toHaveLength(105);
    expect(port.commits.length).toBeGreaterThanOrEqual(3);
  });
});

describe("workspace bootstrap and room docs", () => {
  it("bootstraps the workspace doc once per uid", async () => {
    const { port, mirror } = await signedIn();
    mirror.push(ev("e1", 1), PREFER);
    await mirror.flush();
    mirror.push(ev("e2", 2), PREFER);
    await mirror.flush();
    expect(port.docs.get("workspaces/u1")).toEqual({ name: "personal", members: { u1: "owner" } });
    expect(port.getDocCalls.filter((p) => p === "workspaces/u1")).toHaveLength(1);
    expect(port.allWrites().filter((w) => w.path === "workspaces/u1")).toHaveLength(1);
  });

  it("does not overwrite an existing workspace doc", async () => {
    const { port, mirror } = make();
    port.docs.set("workspaces/u1", { name: "team", members: { u1: "owner", u2: "member" } });
    mirror.setUid("u1");
    await settle();
    mirror.push(ev("e1", 1), PREFER);
    await mirror.flush();
    expect(port.docs.get("workspaces/u1")).toEqual({ name: "team", members: { u1: "owner", u2: "member" } });
  });

  it("bootstraps again for a different uid", async () => {
    const { port, mirror } = await signedIn();
    mirror.push(ev("e1", 1), PREFER);
    await mirror.flush();
    mirror.setUid("u2");
    await settle();
    mirror.push(ev("e2", 2), PREFER);
    await mirror.flush();
    expect(port.docs.get("workspaces/u2")).toEqual({ name: "personal", members: { u2: "owner" } });
  });

  it("writes a room doc with the max lamport seen", async () => {
    const { port, clock, mirror } = await signedIn();
    mirror.push(ev("e1", 2), PREFER);
    mirror.push(ev("e2", 9), PREFER);
    mirror.push(ev("e3", 4), PREFER);
    await mirror.flush();
    expect(port.docs.get(cloudPaths.room("u1", "room-a"))).toEqual({
      room: "room-a", floor: "PREFER_ON_DEVICE", last_lamport: 9, updated_at: clock.nowValue,
    });
    mirror.push(ev("e4", 5), PREFER);
    await mirror.flush();
    expect(port.docs.get(cloudPaths.room("u1", "room-a"))?.["last_lamport"]).toBe(9);
  });

  it("writes one room doc per touched room", async () => {
    const { port, mirror } = await signedIn();
    mirror.push(ev("e1", 1), PREFER);
    mirror.push(ev("e2", 7, { room: "room-b" }), PREFER);
    await mirror.flush();
    expect(port.docs.get(cloudPaths.room("u1", "room-a"))?.["last_lamport"]).toBe(1);
    expect(port.docs.get(cloudPaths.room("u1", "room-b"))?.["last_lamport"]).toBe(7);
  });
});

describe("uid changes", () => {
  it("queues while signed out and flushes on setUid", async () => {
    const { port, clock, mirror } = make();
    mirror.push(ev("e1", 1), PREFER);
    clock.advance(5000);
    await settle();
    expect(port.commits).toEqual([]);
    expect(mirror.stats().queued).toBe(1);
    mirror.setUid("u1");
    await settle();
    expect(port.eventWrites(cloudPaths.roomEvents("u1", "room-a"))).toHaveLength(1);
  });

  it("setUid(null) pauses writes and keeps the queue", async () => {
    const { port, clock, mirror } = await signedIn();
    mirror.push(ev("e1", 1), PREFER);
    mirror.setUid(null);
    clock.advance(5000);
    await settle();
    await mirror.flush();
    expect(port.commits).toEqual([]);
    expect(mirror.stats().queued).toBe(1);
    mirror.setUid("u1");
    await settle();
    expect(port.eventWrites(cloudPaths.roomEvents("u1", "room-a"))).toHaveLength(1);
  });

  it("does not re-send written events on uid change but sends queued ones to the new uid", async () => {
    const { port, mirror } = await signedIn();
    mirror.push(ev("e1", 1), PREFER);
    await mirror.flush();
    mirror.push(ev("e2", 2), PREFER);
    mirror.setUid("u2");
    await mirror.flush();
    expect(port.eventWrites(cloudPaths.roomEvents("u2", "room-a")).map((w) => w.data["id"])).toEqual(["e2"]);
  });

  it("writes the same id under a new uid and dedupes it again under the old uid", async () => {
    const { port, mirror } = await signedIn();
    mirror.push(ev("e1", 1), PREFER);
    await mirror.flush();
    mirror.setUid("u2");
    await settle();
    mirror.push(ev("e1", 1), PREFER);
    await mirror.flush();
    expect(port.eventWrites(cloudPaths.roomEvents("u2", "room-a"))).toHaveLength(1);
    mirror.setUid("u1");
    await settle();
    mirror.push(ev("e1", 1), PREFER);
    await mirror.flush();
    expect(port.eventWrites(cloudPaths.roomEvents("u1", "room-a"))).toHaveLength(1);
  });
});

describe("failures and backoff", () => {
  it("keeps events queued on failure and retries successfully", async () => {
    const { port, clock, mirror } = await signedIn();
    mirror.push(ev("e1", 1), PREFER);
    port.failNext = 1;
    port.failError = new Error("unavailable");
    await mirror.flush();
    expect(mirror.stats().queued).toBe(1);
    expect(mirror.stats().lastError).toContain("unavailable");
    clock.advance(CLOUD_LIMITS.flushMs);
    await settle();
    expect(port.eventWrites(cloudPaths.roomEvents("u1", "room-a"))).toHaveLength(1);
    expect(mirror.stats()).toMatchObject({ queued: 0, written: 1, lastError: null });
  });

  it("doubles the retry delay up to the ceiling", async () => {
    const { port, clock, mirror } = await signedIn();
    mirror.push(ev("e1", 1), PREFER);
    port.failNext = 50;
    port.failError = new Error("unavailable");
    const before = clock.delays.length;
    await mirror.flush();
    for (let i = 0; i < 6; i += 1) {
      const delay = clock.delays[clock.delays.length - 1] ?? 0;
      clock.advance(delay);
      await settle();
    }
    const retries = clock.delays.slice(before);
    expect(retries.slice(0, 4)).toEqual([750, 1500, 3000, 6000]);
    expect(Math.max(...retries)).toBeLessThanOrEqual(CLOUD_LIMITS.retryMaxMs);
    expect(retries[retries.length - 1]).toBe(CLOUD_LIMITS.retryMaxMs);
  });

  it("stops retrying on permission-denied until the next setUid", async () => {
    const { port, clock, mirror } = await signedIn();
    mirror.push(ev("e1", 1), PREFER);
    port.failNext = 1;
    port.failError = permDenied();
    await mirror.flush();
    expect(mirror.stats().lastError).toContain("permission-denied");
    const attempts = port.attempts;
    clock.advance(CLOUD_LIMITS.retryMaxMs * 3);
    await settle();
    await mirror.flush();
    expect(port.attempts).toBe(attempts);
    expect(mirror.stats().queued).toBe(1);
    mirror.setUid("u1");
    await settle();
    expect(port.eventWrites(cloudPaths.roomEvents("u1", "room-a"))).toHaveLength(1);
  });

  it("reads the error code from a non-Error rejection", async () => {
    const { port, mirror } = await signedIn();
    mirror.push(ev("e1", 1), PREFER);
    port.failNext = 1;
    port.failError = { code: "resource-exhausted" };
    await mirror.flush();
    expect(mirror.stats().lastError).toBe("resource-exhausted");
  });
});

describe("shares", () => {
  it("creates the share doc and copies new events into it", async () => {
    const { port, clock, mirror } = await signedIn();
    mirror.setShare("room-a", SHARE);
    await mirror.flush();
    expect(port.docs.get(cloudPaths.share(SHARE))).toEqual({
      owner_uid: "u1", room: "room-a", created_at: clock.nowValue, revoked: false,
    });
    mirror.push(ev("e1", 1), PREFER);
    await mirror.flush();
    expect(port.docs.get(`${cloudPaths.shareEvents(SHARE)}/e1`)).toMatchObject({ id: "e1" });
  });

  it("back-fills events already written for the room", async () => {
    const { port, mirror } = await signedIn();
    mirror.push(ev("e2", 2), PREFER);
    mirror.push(ev("e1", 1), PREFER);
    mirror.push(ev("e9", 9, { room: "room-b" }), PREFER);
    await mirror.flush();
    mirror.setShare("room-a", SHARE);
    await mirror.flush();
    const ids = port.eventWrites(cloudPaths.shareEvents(SHARE)).map((w) => w.data["id"]);
    expect(ids).toEqual(["e1", "e2"]);
  });

  it("does not overwrite an existing share doc", async () => {
    const { port, mirror } = await signedIn();
    port.docs.set(cloudPaths.share(SHARE), { owner_uid: "u1", room: "room-a", created_at: 42, revoked: false });
    mirror.setShare("room-a", SHARE);
    await mirror.flush();
    expect(port.docs.get(cloudPaths.share(SHARE))?.["created_at"]).toBe(42);
    expect(port.allWrites().filter((w) => w.path === cloudPaths.share(SHARE))).toEqual([]);
  });

  it("revokes the share and stops copying on setShare(room, null)", async () => {
    const { port, mirror } = await signedIn();
    mirror.setShare("room-a", SHARE);
    mirror.push(ev("e1", 1), PREFER);
    await mirror.flush();
    mirror.setShare("room-a", null);
    await mirror.flush();
    expect(port.docs.get(cloudPaths.share(SHARE))).toMatchObject({ owner_uid: "u1", room: "room-a", revoked: true });
    mirror.push(ev("e2", 2), PREFER);
    await mirror.flush();
    expect(port.docs.has(`${cloudPaths.shareEvents(SHARE)}/e2`)).toBe(false);
  });

  it("counts share copies inside the batch limit", async () => {
    const { port, mirror } = await signedIn();
    mirror.setShare("room-a", SHARE);
    await mirror.flush();
    for (let i = 0; i < 60; i += 1) mirror.push(ev(`e${i}`, i), PREFER);
    await mirror.flush();
    for (const commit of port.commits) expect(commit.length).toBeLessThanOrEqual(CLOUD_LIMITS.batchMax);
    expect(port.eventWrites(cloudPaths.shareEvents(SHARE))).toHaveLength(60);
    expect(port.eventWrites(cloudPaths.roomEvents("u1", "room-a"))).toHaveLength(60);
  });

  it("back-fills on share set after uid resume when share was set signed out", async () => {
    const { port, mirror } = await signedIn();
    mirror.push(ev("e1", 1), PREFER);
    await mirror.flush();
    mirror.setUid(null);
    mirror.setShare("room-a", SHARE);
    await mirror.flush();
    expect(port.docs.has(cloudPaths.share(SHARE))).toBe(false);
    mirror.setUid("u1");
    await mirror.flush();
    expect(port.docs.get(`${cloudPaths.shareEvents(SHARE)}/e1`)).toMatchObject({ id: "e1" });
  });
});

describe("lifecycle and stats", () => {
  it("starts with empty stats", () => {
    const { mirror } = make();
    expect(mirror.stats()).toEqual({ queued: 0, written: 0, dropped: 0, skippedPrivate: 0, lastError: null });
  });

  it("dispose cancels the pending debounce", async () => {
    const { port, clock, mirror } = await signedIn();
    mirror.push(ev("e1", 1), PREFER);
    mirror.dispose();
    expect(clock.pending()).toBe(0);
    clock.advance(10000);
    await settle();
    expect(port.commits).toEqual([]);
    expect(mirror.stats().queued).toBe(1);
  });

  it("flush resolves as a no-op without a uid or queue", async () => {
    const { port, mirror } = make();
    await expect(mirror.flush()).resolves.toBeUndefined();
    mirror.setUid("u1");
    await settle();
    await expect(mirror.flush()).resolves.toBeUndefined();
    expect(port.commits).toEqual([]);
  });
});

describe("integration review fixes", () => {
  it("a share revoked before it was created writes nothing and does not block mirroring", async () => {
    const { port, mirror } = await signedIn();
    mirror.push(ev("e1", 1), PREFER);
    mirror.setShare("room-a", SHARE);
    mirror.setShare("room-a", null);
    await mirror.flush();
    await settle();
    expect(port.allWrites().some((w) => w.path === cloudPaths.share(SHARE))).toBe(false);
    mirror.push(ev("e2", 2), PREFER);
    await mirror.flush();
    expect(mirror.stats().lastError).toBeNull();
    expect(port.docs.has(`${cloudPaths.roomEvents("u1", "room-a")}/e2`)).toBe(true);
  });

  it("re-sends a room doc whose own commit failed after its events landed", async () => {
    const { port, mirror } = await signedIn();
    let commitNo = 0;
    const real = port.commit.bind(port);
    port.commit = (writes) => {
      commitNo += 1;
      // Fail only the batch that carries the room doc.
      if (writes.some((w) => w.path === cloudPaths.room("u1", "room-a")) && commitNo < 4) return Promise.reject(new Error("unavailable"));
      return real(writes);
    };
    for (let i = 1; i <= CLOUD_LIMITS.batchMax; i += 1) mirror.push(ev(`e${i}`, i), PREFER);
    await mirror.flush();
    await settle();
    expect(port.docs.has(cloudPaths.room("u1", "room-a"))).toBe(false);
    await mirror.flush();
    await settle();
    expect(port.docs.get(cloudPaths.room("u1", "room-a"))).toMatchObject({ room: "room-a", last_lamport: CLOUD_LIMITS.batchMax });
  });
});
