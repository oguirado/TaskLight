import { describe, expect, it, vi } from "vitest";
import type { RoomEvent } from "../../../../src/agents/types";
import { createRoomReader } from "../../../../src/cloud/room_reader";
import {
  cloudPaths,
  type CloudSourceState,
  type FirestoreRoomPort,
  type RoomReaderSink,
  type Unsubscribe,
} from "../../../../src/cloud/types";

const UID = "uid-1";
const SHARE = "a1234567890123456789"; // 20 alphanumeric chars

type Docs = Record<string, unknown>[];
type Cb = (docs: Docs) => void;

interface Listener {
  path: string;
  kind: "docs" | "ordered";
  cb: Cb;
  onError: (code: string) => void;
  active: boolean;
  unsubscribes: number;
}

class FakePort implements FirestoreRoomPort {
  listeners: Listener[] = [];
  docsByPath = new Map<string, Record<string, unknown> | null>();
  getDocCalls: string[] = [];
  getDocHandler: ((path: string) => Promise<Record<string, unknown> | null>) | null = null;

  commit = vi.fn(async (_writes: ReadonlyArray<{ path: string; data: Record<string, unknown> }>): Promise<void> => {});

  listenDocs(path: string, cb: Cb, onError: (code: string) => void): Unsubscribe {
    return this.add(path, "docs", cb, onError);
  }
  listenOrdered(path: string, cb: Cb, onError: (code: string) => void): Unsubscribe {
    return this.add(path, "ordered", cb, onError);
  }
  private add(path: string, kind: Listener["kind"], cb: Cb, onError: (code: string) => void): Unsubscribe {
    const l: Listener = { path, kind, cb, onError, active: true, unsubscribes: 0 };
    this.listeners.push(l);
    return () => {
      l.active = false;
      l.unsubscribes += 1;
    };
  }

  async getDoc(path: string): Promise<Record<string, unknown> | null> {
    this.getDocCalls.push(path);
    if (this.getDocHandler) return this.getDocHandler(path);
    return this.docsByPath.get(path) ?? null;
  }

  active(path: string): Listener | undefined {
    return this.listeners.find((l) => l.path === path && l.active);
  }
  registrations(path: string): number {
    return this.listeners.filter((l) => l.path === path).length;
  }
  emit(path: string, docs: Docs): void {
    const l = this.active(path);
    if (!l) throw new Error(`no active listener for ${path}`);
    l.cb(docs);
  }
  emitError(path: string, code: string): void {
    const l = this.active(path);
    if (!l) throw new Error(`no active listener for ${path}`);
    l.onError(code);
  }
  /** Latest callback for a path, even after unsubscribe (stale-delivery simulation). */
  staleCb(path: string): Cb {
    const l = [...this.listeners].reverse().find((x) => x.path === path);
    if (!l) throw new Error(`no listener for ${path}`);
    return l.cb;
  }
}

class FakeSink implements RoomReaderSink {
  roomsCalls: Array<Array<{ room: string; floor: string }>> = [];
  events: Array<{ room: string; event: RoomEvent }> = [];
  states: CloudSourceState[] = [];
  onRooms(rooms: Array<{ room: string; floor: "PREFER_ON_DEVICE" | "ONLY_ON_DEVICE" }>): void {
    this.roomsCalls.push(rooms.map((r) => ({ ...r })));
  }
  onEvent(room: string, event: RoomEvent): void {
    this.events.push({ room, event });
  }
  onState(state: CloudSourceState): void {
    this.states.push(state);
  }
  ids(): string[] {
    return this.events.map((e) => e.event.id);
  }
}

function setup() {
  const port = new FakePort();
  const sink = new FakeSink();
  const logs: string[] = [];
  const reader = createRoomReader({ port, sink, log: (m) => logs.push(m) });
  return { port, sink, logs, reader };
}

function roomDoc(room: string, patch: Record<string, unknown> = {}): Record<string, unknown> {
  return { room, floor: "PREFER_ON_DEVICE", last_lamport: 0, updated_at: 1, ...patch };
}
function doc(room: string, id: string, lamport: number, patch: Record<string, unknown> = {}): Record<string, unknown> {
  return { id, lamport, ts: 1700000000000, room, agent: "w", act: "step", text: `t-${id}`, ...patch };
}
async function tick(): Promise<void> {
  await new Promise((r) => setTimeout(r, 0));
}
function startWs(port: FakePort, reader: ReturnType<typeof setup>["reader"], rooms: string[]) {
  reader.startWorkspace(UID);
  port.emit(cloudPaths.rooms(UID), rooms.map((r) => roomDoc(r)));
}

describe("workspace", () => {
  it("starts idle", () => {
    const { reader, sink } = setup();
    expect(reader.state()).toEqual({ kind: "idle" });
    expect(sink.states).toEqual([]);
  });

  it("startWorkspace enters loading and notifies", () => {
    const { reader, sink } = setup();
    reader.startWorkspace(UID);
    expect(reader.state()).toEqual({ kind: "loading" });
    expect(sink.states).toEqual([{ kind: "loading" }]);
  });

  it("emits sorted rooms, live state, and a listener per room", () => {
    const { port, sink, reader } = setup();
    startWs(port, reader, ["zeta", "alpha"]);
    expect(sink.roomsCalls.at(-1)).toEqual([
      { room: "alpha", floor: "PREFER_ON_DEVICE" },
      { room: "zeta", floor: "PREFER_ON_DEVICE" },
    ]);
    expect(reader.state()).toEqual({ kind: "live", rooms: ["alpha", "zeta"] });
    expect(sink.states.at(-1)).toEqual({ kind: "live", rooms: ["alpha", "zeta"] });
    expect(port.active(cloudPaths.roomEvents(UID, "alpha"))).toBeTruthy();
    expect(port.active(cloudPaths.roomEvents(UID, "zeta"))).toBeTruthy();
  });

  it("goes live with an empty room list", () => {
    const { port, sink, reader } = setup();
    reader.startWorkspace(UID);
    port.emit(cloudPaths.rooms(UID), []);
    expect(sink.roomsCalls.at(-1)).toEqual([]);
    expect(reader.state()).toEqual({ kind: "live", rooms: [] });
  });

  it("filters invalid room docs", () => {
    const { port, sink, reader } = setup();
    reader.startWorkspace(UID);
    port.emit(cloudPaths.rooms(UID), [
      roomDoc("good"),
      roomDoc("Bad Room"),
      roomDoc("-bad"),
      roomDoc("private", { floor: "ONLY_ON_DEVICE" }),
      roomDoc("nofloor", { floor: undefined }),
      { floor: "PREFER_ON_DEVICE" },
      roomDoc("good"),
    ]);
    expect(sink.roomsCalls.at(-1)).toEqual([{ room: "good", floor: "PREFER_ON_DEVICE" }]);
    expect(reader.state()).toEqual({ kind: "live", rooms: ["good"] });
    expect(port.registrations(cloudPaths.roomEvents(UID, "good"))).toBe(1);
  });

  it("subscribes only newly appearing rooms", () => {
    const { port, reader } = setup();
    startWs(port, reader, ["alpha"]);
    port.emit(cloudPaths.rooms(UID), [roomDoc("alpha"), roomDoc("beta")]);
    expect(port.registrations(cloudPaths.roomEvents(UID, "alpha"))).toBe(1);
    expect(port.registrations(cloudPaths.roomEvents(UID, "beta"))).toBe(1);
    expect(reader.state()).toEqual({ kind: "live", rooms: ["alpha", "beta"] });
  });

  it("unsubscribes rooms that disappear", () => {
    const { port, sink, reader } = setup();
    startWs(port, reader, ["alpha", "beta"]);
    const beta = port.listeners.find((l) => l.path === cloudPaths.roomEvents(UID, "beta"));
    port.emit(cloudPaths.rooms(UID), [roomDoc("alpha")]);
    expect(beta?.active).toBe(false);
    expect(beta?.unsubscribes).toBe(1);
    expect(port.active(cloudPaths.roomEvents(UID, "alpha"))).toBeTruthy();
    expect(reader.state()).toEqual({ kind: "live", rooms: ["alpha"] });
    expect(sink.roomsCalls.at(-1)).toEqual([{ room: "alpha", floor: "PREFER_ON_DEVICE" }]);
  });

  it("delivers events in lamport order via onEvent with the room", () => {
    const { port, sink, reader } = setup();
    startWs(port, reader, ["alpha"]);
    port.emit(cloudPaths.roomEvents(UID, "alpha"), [
      doc("alpha", "e3", 3),
      doc("alpha", "e1", 1),
      doc("alpha", "e2", 2),
    ]);
    expect(sink.ids()).toEqual(["e1", "e2", "e3"]);
    expect(sink.events.every((e) => e.room === "alpha")).toBe(true);
    expect(sink.events[0]?.event).toMatchObject({ id: "e1", lamport: 1, room: "alpha", act: "step" });
  });

  it("dedupes across snapshots by id", () => {
    const { port, sink, reader } = setup();
    startWs(port, reader, ["alpha"]);
    const p = cloudPaths.roomEvents(UID, "alpha");
    port.emit(p, [doc("alpha", "e1", 1), doc("alpha", "e2", 2)]);
    port.emit(p, [doc("alpha", "e1", 1), doc("alpha", "e2", 2), doc("alpha", "e3", 3)]);
    port.emit(p, [doc("alpha", "e3", 3)]);
    expect(sink.ids()).toEqual(["e1", "e2", "e3"]);
  });

  it("dedupes duplicate ids within one snapshot", () => {
    const { port, sink, reader } = setup();
    startWs(port, reader, ["alpha"]);
    port.emit(cloudPaths.roomEvents(UID, "alpha"), [doc("alpha", "e1", 1), doc("alpha", "e1", 1)]);
    expect(sink.ids()).toEqual(["e1"]);
  });

  it("same id in two rooms is delivered for each room", () => {
    const { port, sink, reader } = setup();
    startWs(port, reader, ["alpha", "beta"]);
    port.emit(cloudPaths.roomEvents(UID, "alpha"), [doc("alpha", "e1", 1)]);
    port.emit(cloudPaths.roomEvents(UID, "beta"), [doc("beta", "e1", 1)]);
    expect(sink.events.map((e) => `${e.room}:${e.event.id}`)).toEqual(["alpha:e1", "beta:e1"]);
  });

  it("skips invalid docs, logs once per id, still delivers valid ones", () => {
    const { port, sink, reader, logs } = setup();
    startWs(port, reader, ["alpha"]);
    const p = cloudPaths.roomEvents(UID, "alpha");
    const bad = doc("alpha", "bad1", 2, { act: "shrug" });
    port.emit(p, [doc("alpha", "e1", 1), bad]);
    port.emit(p, [doc("alpha", "e1", 1), bad, doc("alpha", "e2", 3)]);
    expect(sink.ids()).toEqual(["e1", "e2"]);
    expect(logs.filter((m) => m.includes("bad1"))).toHaveLength(1);
  });

  it("skips docs whose room field does not match the listener room", () => {
    const { port, sink, reader } = setup();
    startWs(port, reader, ["alpha"]);
    port.emit(cloudPaths.roomEvents(UID, "alpha"), [doc("beta", "e1", 1), doc("alpha", "e2", 2)]);
    expect(sink.ids()).toEqual(["e2"]);
  });

  it("works without a log callback on invalid docs", () => {
    const port = new FakePort();
    const sink = new FakeSink();
    const reader = createRoomReader({ port, sink });
    startWs(port, reader, ["alpha"]);
    expect(() =>
      port.emit(cloudPaths.roomEvents(UID, "alpha"), [{ nope: true }, doc("alpha", "e1", 1)]),
    ).not.toThrow();
    expect(sink.ids()).toEqual(["e1"]);
  });

  it("rooms listener error sets error state and notifies", () => {
    const { port, sink, reader } = setup();
    reader.startWorkspace(UID);
    port.emitError(cloudPaths.rooms(UID), "unavailable");
    expect(reader.state()).toEqual({ kind: "error", code: "unavailable" });
    expect(sink.states.at(-1)).toEqual({ kind: "error", code: "unavailable" });
  });

  it("event listener error in workspace passes the code through", () => {
    const { port, reader } = setup();
    startWs(port, reader, ["alpha"]);
    port.emitError(cloudPaths.roomEvents(UID, "alpha"), "permission-denied");
    expect(reader.state()).toEqual({ kind: "error", code: "permission-denied" });
  });
});

describe("share", () => {
  function shareSetup(docValue: Record<string, unknown> | null) {
    const s = setup();
    s.port.docsByPath.set(cloudPaths.share(SHARE), docValue);
    return s;
  }

  it("happy path: onRooms, live, share events listener, events delivered", async () => {
    const { port, sink, reader } = shareSetup({ owner_uid: "o", room: "shared-room", created_at: 1, revoked: false });
    reader.startShare(SHARE);
    expect(reader.state()).toEqual({ kind: "loading" });
    await tick();
    expect(port.getDocCalls).toEqual([cloudPaths.share(SHARE)]);
    expect(sink.roomsCalls.at(-1)).toEqual([{ room: "shared-room", floor: "PREFER_ON_DEVICE" }]);
    expect(reader.state()).toEqual({ kind: "live", rooms: ["shared-room"] });
    port.emit(cloudPaths.shareEvents(SHARE), [doc("shared-room", "e2", 2), doc("shared-room", "e1", 1)]);
    expect(sink.ids()).toEqual(["e1", "e2"]);
  });

  it.each(["short", "a123456789012345678", "a12345678901234567890", "has-dash-1234567890", ""])(
    "rejects bad share id %j with bad_share and no read",
    (bad) => {
      const { port, sink, reader } = setup();
      reader.startShare(bad);
      expect(reader.state()).toEqual({ kind: "error", code: "bad_share" });
      expect(sink.states.at(-1)).toEqual({ kind: "error", code: "bad_share" });
      expect(port.getDocCalls).toEqual([]);
      expect(sink.roomsCalls).toEqual([]);
    },
  );

  it("absent share doc gives share_not_found", async () => {
    const { sink, reader } = shareSetup(null);
    reader.startShare(SHARE);
    await tick();
    expect(reader.state()).toEqual({ kind: "error", code: "share_not_found" });
    expect(sink.roomsCalls).toEqual([]);
  });

  it("revoked share gives share_revoked and no listener", async () => {
    const { port, sink, reader } = shareSetup({ owner_uid: "o", room: "shared-room", created_at: 1, revoked: true });
    reader.startShare(SHARE);
    await tick();
    expect(reader.state()).toEqual({ kind: "error", code: "share_revoked" });
    expect(sink.roomsCalls).toEqual([]);
    expect(port.registrations(cloudPaths.shareEvents(SHARE))).toBe(0);
  });

  it("permission-denied on the share listener maps to share_revoked", async () => {
    const { port, reader } = shareSetup({ owner_uid: "o", room: "shared-room", created_at: 1, revoked: false });
    reader.startShare(SHARE);
    await tick();
    port.emitError(cloudPaths.shareEvents(SHARE), "permission-denied");
    expect(reader.state()).toEqual({ kind: "error", code: "share_revoked" });
  });

  it("other share listener errors pass through", async () => {
    const { port, reader } = shareSetup({ owner_uid: "o", room: "shared-room", created_at: 1, revoked: false });
    reader.startShare(SHARE);
    await tick();
    port.emitError(cloudPaths.shareEvents(SHARE), "unavailable");
    expect(reader.state()).toEqual({ kind: "error", code: "unavailable" });
  });

  it("getDoc rejection with permission-denied maps to share_revoked", async () => {
    const { port, reader } = setup();
    port.getDocHandler = async () => {
      throw Object.assign(new Error("nope"), { code: "permission-denied" });
    };
    reader.startShare(SHARE);
    await tick();
    expect(reader.state()).toEqual({ kind: "error", code: "share_revoked" });
  });

  it("getDoc rejection with another code surfaces that code", async () => {
    const { port, reader } = setup();
    port.getDocHandler = async () => {
      throw Object.assign(new Error("boom"), { code: "unavailable" });
    };
    reader.startShare(SHARE);
    await tick();
    expect(reader.state()).toEqual({ kind: "error", code: "unavailable" });
  });

  it("share doc without a valid room gives share_not_found", async () => {
    const { reader } = shareSetup({ owner_uid: "o", room: "Bad Room", created_at: 1, revoked: false });
    reader.startShare(SHARE);
    await tick();
    expect(reader.state()).toEqual({ kind: "error", code: "share_not_found" });
  });
});

describe("stop and restart", () => {
  it("stop unsubscribes everything and returns to idle", () => {
    const { port, sink, reader } = setup();
    startWs(port, reader, ["alpha", "beta"]);
    reader.stop();
    expect(reader.state()).toEqual({ kind: "idle" });
    expect(sink.states.at(-1)).toEqual({ kind: "idle" });
    expect(port.listeners.every((l) => !l.active)).toBe(true);
  });

  it("after stop, the next start re-emits events from scratch", () => {
    const { port, sink, reader } = setup();
    startWs(port, reader, ["alpha"]);
    port.emit(cloudPaths.roomEvents(UID, "alpha"), [doc("alpha", "e1", 1)]);
    reader.stop();
    startWs(port, reader, ["alpha"]);
    port.emit(cloudPaths.roomEvents(UID, "alpha"), [doc("alpha", "e1", 1), doc("alpha", "e2", 2)]);
    expect(sink.ids()).toEqual(["e1", "e1", "e2"]);
  });

  it("starting again without stop does not re-emit already emitted events", () => {
    const { port, sink, reader } = setup();
    startWs(port, reader, ["alpha"]);
    port.emit(cloudPaths.roomEvents(UID, "alpha"), [doc("alpha", "e1", 1)]);
    reader.startWorkspace(UID);
    port.emit(cloudPaths.rooms(UID), [roomDoc("alpha")]);
    port.emit(cloudPaths.roomEvents(UID, "alpha"), [doc("alpha", "e1", 1), doc("alpha", "e2", 2)]);
    expect(sink.ids()).toEqual(["e1", "e2"]);
  });

  it("starting a share tears down workspace listeners", async () => {
    const { port, reader } = setup();
    port.docsByPath.set(cloudPaths.share(SHARE), { owner_uid: "o", room: "shared-room", created_at: 1, revoked: false });
    startWs(port, reader, ["alpha"]);
    reader.startShare(SHARE);
    await tick();
    expect(port.active(cloudPaths.rooms(UID))).toBeUndefined();
    expect(port.active(cloudPaths.roomEvents(UID, "alpha"))).toBeUndefined();
    expect(port.active(cloudPaths.shareEvents(SHARE))).toBeTruthy();
  });

  it("ignores stale snapshots delivered after stop", () => {
    const { port, sink, reader } = setup();
    startWs(port, reader, ["alpha"]);
    const stale = port.staleCb(cloudPaths.roomEvents(UID, "alpha"));
    const staleRooms = port.staleCb(cloudPaths.rooms(UID));
    reader.stop();
    stale([doc("alpha", "e1", 1)]);
    staleRooms([roomDoc("beta")]);
    expect(sink.ids()).toEqual([]);
    expect(reader.state()).toEqual({ kind: "idle" });
  });

  it("stop during a pending share read prevents the share from starting", async () => {
    const { port, sink, reader } = setup();
    const resolvers: Array<(v: Record<string, unknown> | null) => void> = [];
    port.getDocHandler = () =>
      new Promise<Record<string, unknown> | null>((res) => {
        resolvers.push(res);
      });
    reader.startShare(SHARE);
    reader.stop();
    resolvers[0]?.({ owner_uid: "o", room: "shared-room", created_at: 1, revoked: false });
    await tick();
    expect(reader.state()).toEqual({ kind: "idle" });
    expect(sink.roomsCalls).toEqual([]);
    expect(port.registrations(cloudPaths.shareEvents(SHARE))).toBe(0);
  });

  it("double stop is harmless", () => {
    const { reader } = setup();
    reader.stop();
    expect(() => reader.stop()).not.toThrow();
    expect(reader.state()).toEqual({ kind: "idle" });
  });
});
