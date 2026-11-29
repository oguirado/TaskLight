// R90 mirror debts: D1 account switch, D2 re-share after revoke, D3 revoke doc shape.
import { describe, expect, it } from "vitest";
import type { RoomEvent } from "../../../../src/agents/types";
import { createRoomMirror } from "../../../../src/cloud/room_mirror";
import { CLOUD_LIMITS, cloudPaths } from "../../../../src/cloud/types";
import type { FirestoreRoomPort, RoomFloor, RoomMirror } from "../../../../src/cloud/types";

const PREFER: RoomFloor = "PREFER_ON_DEVICE";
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

// Fails every commit that carries u1's room doc, so the events land and only the room doc is lost.
function failU1RoomDoc(port: FakePort): void {
  const real = port.commit.bind(port);
  port.commit = (writes) => {
    if (writes.some((w) => w.path === cloudPaths.room("u1", "room-a"))) {
      return Promise.reject(new Error("unavailable"));
    }
    return real(writes);
  };
}

describe("D1 account switch", () => {
  it("writes nothing of u1 under u2 after a lost room-doc commit", async () => {
    const { port, mirror } = await signedIn();
    failU1RoomDoc(port);
    for (let i = 1; i <= CLOUD_LIMITS.batchMax; i += 1) mirror.push(ev(`e${i}`, i), PREFER);
    await mirror.flush();
    await settle();
    expect(port.docs.has(cloudPaths.room("u1", "room-a"))).toBe(false);
    expect(mirror.stats().lastError).toContain("unavailable");

    mirror.setUid("u2");
    await settle();
    await mirror.flush();
    await settle();

    expect(port.allWrites().filter((w) => w.path.startsWith("workspaces/u2/"))).toEqual([]);
    expect(port.docs.has(cloudPaths.room("u2", "room-a"))).toBe(false);
    expect(port.eventWrites(cloudPaths.roomEvents("u2", "room-a"))).toEqual([]);
  });

  it("writes nothing of u1 under u2 when a sign-out sits between the accounts", async () => {
    const { port, mirror } = await signedIn();
    failU1RoomDoc(port);
    for (let i = 1; i <= CLOUD_LIMITS.batchMax; i += 1) mirror.push(ev(`e${i}`, i), PREFER);
    await mirror.flush();
    await settle();
    mirror.setUid(null);
    await settle();
    mirror.setUid("u2");
    await settle();
    await mirror.flush();
    await settle();
    expect(port.allWrites().filter((w) => w.path.startsWith("workspaces/u2/"))).toEqual([]);
  });

  it("starts u2 room docs from u2 lamport, not from the u1 maximum", async () => {
    const { port, clock, mirror } = await signedIn();
    failU1RoomDoc(port);
    for (let i = 1; i <= CLOUD_LIMITS.batchMax; i += 1) mirror.push(ev(`e${i}`, i), PREFER);
    await mirror.flush();
    await settle();
    expect(port.docs.has(cloudPaths.room("u1", "room-a"))).toBe(false);

    mirror.setUid("u2");
    await settle();
    mirror.push(ev("e200", 5), PREFER);
    await mirror.flush();
    await settle();

    expect(port.docs.get(cloudPaths.room("u2", "room-a"))).toEqual({
      room: "room-a", floor: "PREFER_ON_DEVICE", last_lamport: 5, updated_at: clock.nowValue,
    });
  });
});

describe("D2 re-share after revoke", () => {
  it("refuses a revoked share id and reports share_revoked", async () => {
    const { port, mirror } = await signedIn();
    mirror.setShare("room-a", SHARE);
    await mirror.flush();
    expect(port.docs.get(cloudPaths.share(SHARE))).toMatchObject({ owner_uid: "u1", revoked: false });

    mirror.push(ev("e1", 1), PREFER);
    await mirror.flush();
    expect(port.docs.has(`${cloudPaths.shareEvents(SHARE)}/e1`)).toBe(true);

    mirror.setShare("room-a", null);
    await mirror.flush();
    expect(port.docs.get(cloudPaths.share(SHARE))?.["revoked"]).toBe(true);

    mirror.push(ev("e2", 2), PREFER);
    await mirror.flush();
    mirror.setShare("room-a", SHARE);
    await mirror.flush();
    await settle();

    expect(mirror.stats().lastError).toBe("share_revoked");
    expect(port.docs.get(cloudPaths.share(SHARE))?.["revoked"]).toBe(true);
    expect(port.docs.has(`${cloudPaths.shareEvents(SHARE)}/e2`)).toBe(false);

    mirror.push(ev("e3", 3), PREFER);
    await mirror.flush();
    expect(port.docs.has(`${cloudPaths.roomEvents("u1", "room-a")}/e3`)).toBe(true);
    expect(port.docs.has(`${cloudPaths.shareEvents(SHARE)}/e3`)).toBe(false);
    expect(port.docs.has(`${cloudPaths.shareEvents(SHARE)}/e2`)).toBe(false);
  });
});

describe("D3 revoke doc shape", () => {
  it("writes only owner_uid, room, created_at and revoked", async () => {
    const { port, mirror } = await signedIn();
    port.docs.set(cloudPaths.share(SHARE), {
      owner_uid: "u1", room: "room-a", created_at: 1234, revoked: false, legacy_note: "keep me out",
    });
    mirror.setShare("room-a", SHARE);
    await mirror.flush();
    mirror.setShare("room-a", null);
    await mirror.flush();
    await settle();

    const writes = port.allWrites().filter((w) => w.path === cloudPaths.share(SHARE));
    expect(writes).toHaveLength(1);
    expect(writes[0]?.data).toEqual({
      owner_uid: "u1", room: "room-a", created_at: 1234, revoked: true,
    });
    expect(Object.keys(writes[0]?.data ?? {}).sort()).toEqual(["created_at", "owner_uid", "revoked", "room"]);
  });
});

describe("R90 review blockers", () => {
  it("B1 an account switch during an in-flight commit neither stalls nor leaks u1 bookkeeping", async () => {
    const { port, mirror } = await signedIn();
    const real = port.commit.bind(port);
    let release: (() => void) | null = null;
    port.commit = (writes) => {
      if (release === null && writes.some((w) => w.path.startsWith("workspaces/u1/rooms/room-a/events/"))) {
        // Hold u1's first event batch; when released, auth has moved on and the write is refused.
        return new Promise<void>((_resolve, reject) => {
          release = () => reject(Object.assign(new Error("permission-denied"), { code: "permission-denied" }));
        });
      }
      return real(writes);
    };
    mirror.push(ev("e1", 1), PREFER);
    const inFlight = mirror.flush();
    await settle();
    expect(release).not.toBeNull();
    mirror.setUid("u2");
    release!();
    await inFlight;
    await settle();
    mirror.push(ev("e2", 2), PREFER);
    await mirror.flush();
    await settle();
    expect(mirror.stats().lastError).toBeNull();
    expect(port.docs.has(`${cloudPaths.roomEvents("u2", "room-a")}/e2`)).toBe(true);
    const roomDoc = port.docs.get(cloudPaths.room("u2", "room-a"));
    expect(roomDoc?.["last_lamport"]).toBe(2);
  });

  it("B2 a share owned by another account is never adopted and never blocks mirroring", async () => {
    const { port, mirror } = await signedIn();
    port.docs.set(cloudPaths.share(SHARE), { owner_uid: "someone-else", room: "room-a", created_at: 1, revoked: false });
    mirror.setShare("room-a", SHARE);
    mirror.push(ev("e1", 1), PREFER);
    await mirror.flush();
    await settle();
    expect(port.eventWrites(cloudPaths.shareEvents(SHARE))).toEqual([]);
    expect(port.docs.has(`${cloudPaths.roomEvents("u1", "room-a")}/e1`)).toBe(true);
    expect(mirror.stats().lastError).toBe("share_foreign");
  });

  it("B2 a share of another room of the same account is never adopted", async () => {
    const { port, mirror } = await signedIn();
    port.docs.set(cloudPaths.share(SHARE), { owner_uid: "u1", room: "room-b", created_at: 1, revoked: false });
    mirror.setShare("room-a", SHARE);
    mirror.push(ev("e1", 1), PREFER);
    await mirror.flush();
    await settle();
    expect(port.eventWrites(cloudPaths.shareEvents(SHARE))).toEqual([]);
    expect(mirror.stats().lastError).toBe("share_foreign");
  });

  it("B3 a share revoked elsewhere after it was ready receives no new events", async () => {
    const { port, mirror } = await signedIn();
    mirror.setShare("room-a", SHARE);
    mirror.push(ev("e1", 1), PREFER);
    await mirror.flush();
    await settle();
    expect(port.docs.has(`${cloudPaths.shareEvents(SHARE)}/e1`)).toBe(true);
    port.docs.set(cloudPaths.share(SHARE), { ...port.docs.get(cloudPaths.share(SHARE))!, revoked: true });
    mirror.push(ev("e2", 2), PREFER);
    await mirror.flush();
    await settle();
    expect(port.docs.has(`${cloudPaths.shareEvents(SHARE)}/e2`)).toBe(false);
    expect(port.docs.has(`${cloudPaths.roomEvents("u1", "room-a")}/e2`)).toBe(true);
    expect(mirror.stats().lastError).toBe("share_revoked");
  });

  it("B3 owed share copies are dropped when their share turns out revoked", async () => {
    const { port, mirror } = await signedIn();
    mirror.setShare("room-a", SHARE);
    mirror.push(ev("e1", 1), PREFER);
    await mirror.flush();
    await settle();
    const real = port.commit.bind(port);
    let failShareOnce = true;
    port.commit = (writes) => {
      if (failShareOnce && writes.some((w) => w.path.startsWith(cloudPaths.shareEvents(SHARE)))) {
        failShareOnce = false;
        // The workspace copy lands, the share copy fails and becomes owed.
        const ws = writes.filter((w) => !w.path.startsWith(cloudPaths.shareEvents(SHARE)));
        return real(ws).then(() => Promise.reject(new Error("unavailable")));
      }
      return real(writes);
    };
    mirror.push(ev("e2", 2), PREFER);
    await mirror.flush();
    await settle();
    port.docs.set(cloudPaths.share(SHARE), { ...port.docs.get(cloudPaths.share(SHARE))!, revoked: true });
    await mirror.flush();
    await settle();
    expect(port.docs.has(`${cloudPaths.shareEvents(SHARE)}/e2`)).toBe(false);
  });
});

describe("R90 round 2: refused share writes never stall the owner's mirror", () => {
  const denied = () => Object.assign(new Error("permission-denied"), { code: "permission-denied" });

  it("R2a a share set while a flush validates another share gets no copy before its own validation", async () => {
    const { port, clock, mirror } = await signedIn();
    const SHARE_B = "C".repeat(20), SHARE2 = "B".repeat(20);
    mirror.setShare("room-b", SHARE_B);
    mirror.push(ev("b1", 1, { room: "room-b" }), PREFER);
    await mirror.flush();
    await settle();
    const real = port.commit.bind(port);
    port.commit = (writes) => {
      // Rules stand-in: a copy into a share doc that does not exist is refused.
      for (const w of writes) {
        const m = /^shares\/([A-Za-z0-9]{20})\/events\//.exec(w.path);
        if (m && !port.docs.has(`shares/${m[1]}`)) return Promise.reject(denied());
      }
      return real(writes);
    };
    const realGet = port.getDoc.bind(port);
    let release: (() => void) | null = null;
    port.getDoc = (path) => {
      if (release === null && path === cloudPaths.share(SHARE_B)) {
        return new Promise((resolve) => { release = () => { void realGet(path).then(resolve); }; });
      }
      return realGet(path);
    };
    mirror.push(ev("e1", 2), PREFER);
    const inFlight = mirror.flush();
    await settle();
    expect(release).not.toBeNull();
    mirror.setShare("room-a", SHARE2);
    release!();
    await inFlight;
    await settle();
    expect(mirror.stats().lastError).toBeNull();
    clock.advance(CLOUD_LIMITS.flushMs * 4);
    await mirror.flush();
    await settle();
    mirror.push(ev("e2", 3), PREFER);
    await mirror.flush();
    await settle();
    expect(mirror.stats().lastError).toBeNull();
    expect(port.docs.has(`${cloudPaths.roomEvents("u1", "room-a")}/e2`)).toBe(true);
    expect(port.docs.has(`${cloudPaths.shareEvents(SHARE2)}/e1`)).toBe(true);
    expect(port.docs.has(`${cloudPaths.shareEvents(SHARE2)}/e2`)).toBe(true);
  });

  it("R2b a revoke landing between validation and the copy drops the share and keeps mirroring", async () => {
    const { port, mirror } = await signedIn();
    mirror.setShare("room-a", SHARE);
    mirror.push(ev("e1", 1), PREFER);
    await mirror.flush();
    await settle();
    const real = port.commit.bind(port);
    port.commit = (writes) => {
      if (writes.some((w) => w.path.startsWith(cloudPaths.shareEvents(SHARE)))) {
        // Revoked elsewhere after this flush validated it: the rules refuse the copy.
        if (writes.some((w) => !w.path.startsWith(cloudPaths.shareEvents(SHARE)))) {
          return Promise.reject(new Error("mixed batch: workspace and share writes must commit apart"));
        }
        return Promise.reject(denied());
      }
      return real(writes);
    };
    mirror.push(ev("e2", 2), PREFER);
    await mirror.flush();
    await settle();
    expect(port.docs.has(`${cloudPaths.roomEvents("u1", "room-a")}/e2`)).toBe(true);
    expect(mirror.stats().lastError).toBe("share_revoked");
    mirror.push(ev("e3", 3), PREFER);
    await mirror.flush();
    await settle();
    expect(port.docs.has(`${cloudPaths.roomEvents("u1", "room-a")}/e3`)).toBe(true);
    expect(mirror.stats().lastError).toBeNull();
  });
});

describe("R90 round 3: refused share-doc writes never stall the owner's mirror", () => {
  const denied = () => Object.assign(new Error("permission-denied"), { code: "permission-denied" });
  /** Rules stand-in for shares/{s}: ids must be 20 alnum; only the owner may update. */
  function enforceShareRules(port: FakePort, uid: string): void {
    const real = port.commit.bind(port);
    port.commit = (writes) => {
      for (const w of writes) {
        const m = /^shares\/([^/]+)$/.exec(w.path);
        if (!m) continue;
        if (!/^[A-Za-z0-9]{20}$/.test(m[1]!)) return Promise.reject(denied());
        const existing = port.docs.get(w.path);
        if (existing && existing["owner_uid"] !== uid) return Promise.reject(denied());
      }
      return real(writes);
    };
  }

  it("R3a a share id the rules refuse is never written and mirroring continues", async () => {
    const { port, mirror } = await signedIn();
    enforceShareRules(port, "u1");
    mirror.setShare("room-a", "bad-id");
    mirror.push(ev("e1", 1), PREFER);
    await mirror.flush();
    await settle();
    expect(port.allWrites().some((w) => w.path.startsWith("shares/bad-id"))).toBe(false);
    expect(port.docs.has(`${cloudPaths.roomEvents("u1", "room-a")}/e1`)).toBe(true);
    mirror.push(ev("e2", 2), PREFER);
    await mirror.flush();
    await settle();
    expect(port.docs.has(`${cloudPaths.roomEvents("u1", "room-a")}/e2`)).toBe(true);
  });

  it("R3a a share creation the rules refuse drops the share and keeps mirroring", async () => {
    const { port, mirror } = await signedIn();
    const real = port.commit.bind(port);
    port.commit = (writes) => writes.some((w) => w.path === cloudPaths.share(SHARE))
      ? Promise.reject(denied()) : real(writes);
    mirror.setShare("room-a", SHARE);
    mirror.push(ev("e1", 1), PREFER);
    await mirror.flush();
    await settle();
    expect(port.docs.has(`${cloudPaths.roomEvents("u1", "room-a")}/e1`)).toBe(true);
    expect(mirror.stats().lastError).toBe("share_revoked");
    mirror.push(ev("e2", 2), PREFER);
    await mirror.flush();
    await settle();
    expect(port.docs.has(`${cloudPaths.roomEvents("u1", "room-a")}/e2`)).toBe(true);
  });

  it("R3b setting then revoking another account's share never stalls mirroring", async () => {
    const { port, mirror } = await signedIn();
    enforceShareRules(port, "u1");
    port.docs.set(cloudPaths.share(SHARE), { owner_uid: "someone-else", room: "room-a", created_at: 1, revoked: false });
    mirror.setShare("room-a", SHARE);
    mirror.setShare("room-a", null);
    mirror.push(ev("e1", 1), PREFER);
    await mirror.flush();
    await settle();
    expect(port.docs.get(cloudPaths.share(SHARE))?.["owner_uid"]).toBe("someone-else");
    expect(port.docs.has(`${cloudPaths.roomEvents("u1", "room-a")}/e1`)).toBe(true);
    mirror.push(ev("e2", 2), PREFER);
    await mirror.flush();
    await settle();
    expect(port.docs.has(`${cloudPaths.roomEvents("u1", "room-a")}/e2`)).toBe(true);
  });

  it("R3b a revoke commit the rules refuse is dropped, not retried forever", async () => {
    const { port, mirror } = await signedIn();
    mirror.setShare("room-a", SHARE);
    mirror.push(ev("e1", 1), PREFER);
    await mirror.flush();
    await settle();
    const real = port.commit.bind(port);
    port.commit = (writes) => writes.some((w) => w.path === cloudPaths.share(SHARE))
      ? Promise.reject(denied()) : real(writes);
    mirror.setShare("room-a", null);
    mirror.push(ev("e2", 2), PREFER);
    await mirror.flush();
    await settle();
    expect(port.docs.has(`${cloudPaths.roomEvents("u1", "room-a")}/e2`)).toBe(true);
    mirror.push(ev("e3", 3), PREFER);
    await mirror.flush();
    await settle();
    expect(port.docs.has(`${cloudPaths.roomEvents("u1", "room-a")}/e3`)).toBe(true);
  });
});

describe("R90 round 4: setShare during an await never cancels or resurrects the wrong share", () => {
  function deferGet(port: FakePort, target: string): { release: () => void; held: () => boolean } {
    const realGet = port.getDoc.bind(port);
    let release: (() => void) | null = null;
    port.getDoc = (path) => {
      if (release === null && path === target) {
        return new Promise((resolve) => { release = () => { void realGet(path).then(resolve); }; });
      }
      return realGet(path);
    };
    return { release: () => release!(), held: () => release !== null };
  }

  it("R4a re-sharing S1 while its revoke is in flight keeps S1 live and still revokes S2", async () => {
    const { port, mirror } = await signedIn();
    const S1 = "D".repeat(20), S2 = "E".repeat(20);
    mirror.setShare("room-a", S1);
    mirror.setShare("room-b", S2);
    mirror.push(ev("a1", 1), PREFER);
    mirror.push(ev("b1", 2, { room: "room-b" }), PREFER);
    await mirror.flush();
    await settle();
    mirror.setShare("room-a", null);
    mirror.setShare("room-b", null);
    const gate = deferGet(port, cloudPaths.share(S1));
    const inFlight = mirror.flush();
    await settle();
    expect(gate.held()).toBe(true);
    mirror.setShare("room-a", S1);
    gate.release();
    await inFlight;
    await mirror.flush();
    await settle();
    expect(port.docs.get(cloudPaths.share(S2))?.["revoked"]).toBe(true);
    expect(port.docs.get(cloudPaths.share(S1))?.["revoked"]).toBe(false);
  });

  it("R4b revoking a share while its flush is in flight writes no further copy to it", async () => {
    const { port, mirror } = await signedIn();
    mirror.setShare("room-a", SHARE);
    mirror.push(ev("e1", 1), PREFER);
    await mirror.flush();
    await settle();
    // Hold the workspace commit: by then this flush has validated SHARE and planned e2's copy.
    const real = port.commit.bind(port);
    let release: (() => void) | null = null;
    port.commit = (writes) => {
      if (release === null && writes.some((w) => w.path.endsWith("/events/e2") && w.path.startsWith("workspaces/"))) {
        return new Promise<void>((resolve) => { release = () => { void real(writes).then(resolve); }; });
      }
      return real(writes);
    };
    mirror.push(ev("e2", 2), PREFER);
    const inFlight = mirror.flush();
    await settle();
    expect(release).not.toBeNull();
    mirror.setShare("room-a", null);
    release!();
    await inFlight;
    await mirror.flush();
    await settle();
    expect(port.docs.has(`${cloudPaths.shareEvents(SHARE)}/e2`)).toBe(false);
    expect(port.docs.has(`${cloudPaths.roomEvents("u1", "room-a")}/e2`)).toBe(true);
    expect(port.docs.get(cloudPaths.share(SHARE))?.["revoked"]).toBe(true);
  });
});

describe("R90 round 5: replacing a share revokes the old one", () => {
  it("R5 replacing a share while its flush is in flight copies nothing more to the old share and revokes it", async () => {
    const { port, clock, mirror } = await signedIn();
    const S2 = "B".repeat(20);
    mirror.setShare("room-a", SHARE);
    mirror.push(ev("e1", 1), PREFER);
    await mirror.flush();
    await settle();
    const real = port.commit.bind(port);
    let release: (() => void) | null = null;
    port.commit = (writes) => {
      if (release === null && writes.some((w) => w.path.endsWith("/events/e2") && w.path.startsWith("workspaces/"))) {
        return new Promise<void>((resolve) => { release = () => { void real(writes).then(resolve); }; });
      }
      return real(writes);
    };
    mirror.push(ev("e2", 2), PREFER);
    const inFlight = mirror.flush();
    await settle();
    expect(release).not.toBeNull();
    mirror.setShare("room-a", S2);
    release!();
    await inFlight;
    await mirror.flush();
    await settle();
    clock.advance(CLOUD_LIMITS.flushMs * 4);
    await mirror.flush();
    await settle();
    expect(port.docs.has(`${cloudPaths.shareEvents(SHARE)}/e2`)).toBe(false);
    expect(port.docs.has(`${cloudPaths.roomEvents("u1", "room-a")}/e2`)).toBe(true);
    expect(port.docs.get(cloudPaths.share(SHARE))?.["revoked"]).toBe(true);
    expect(port.docs.has(`${cloudPaths.shareEvents(S2)}/e1`)).toBe(true);
    expect(port.docs.has(`${cloudPaths.shareEvents(S2)}/e2`)).toBe(true);
  });
});
