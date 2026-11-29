import { describe, expect, it } from "vitest";
import type { RoomEvent } from "../../../../src/agents/types";
import { createRoomReader } from "../../../../src/cloud/room_reader";
import {
  cloudPaths,
  type CloudSourceState,
  type FirestoreRoomPort,
  type RoomFloor,
  type RoomReaderSink,
  type Unsubscribe,
} from "../../../../src/cloud/types";

const UID = "uid-1";
const SHARE = "a1234567890123456789"; // 20 alphanumeric chars

type Docs = Record<string, unknown>[];
type Cb = (docs: Docs) => void;
type ErrCb = (code: string) => void;

interface Listener {
  path: string;
  kind: "docs" | "ordered";
  cb: Cb;
  onError: ErrCb;
  active: boolean;
}

class FakePort implements FirestoreRoomPort {
  listeners: Listener[] = [];
  getDocCalls: string[] = [];
  shareDoc: Record<string, unknown> | null = null;
  shareError: unknown = null;

  async commit(_writes: ReadonlyArray<{ path: string; data: Record<string, unknown> }>): Promise<void> {}

  listenDocs(path: string, cb: Cb, onError: ErrCb): Unsubscribe {
    return this.add(path, "docs", cb, onError);
  }

  listenOrdered(path: string, cb: Cb, onError: ErrCb): Unsubscribe {
    return this.add(path, "ordered", cb, onError);
  }

  async getDoc(path: string): Promise<Record<string, unknown> | null> {
    this.getDocCalls.push(path);
    if (this.shareError !== null) throw this.shareError;
    return this.shareDoc;
  }

  private add(path: string, kind: Listener["kind"], cb: Cb, onError: ErrCb): Unsubscribe {
    const listener: Listener = { path, kind, cb, onError, active: true };
    this.listeners.push(listener);
    return () => {
      listener.active = false;
    };
  }

  active(path: string): Listener | undefined {
    return this.listeners.find((l) => l.path === path && l.active);
  }

  registrations(path: string): number {
    return this.listeners.filter((l) => l.path === path).length;
  }

  emit(path: string, docs: Docs): void {
    const listener = this.active(path);
    if (!listener) throw new Error(`no active listener for ${path}`);
    listener.cb(docs);
  }

  emitError(path: string, code: string): void {
    const listener = this.active(path);
    if (!listener) throw new Error(`no active listener for ${path}`);
    listener.onError(code);
  }

  /** Latest callback for a path, even after unsubscribe (stale-delivery simulation). */
  staleCb(path: string): Cb {
    const listener = [...this.listeners].reverse().find((l) => l.path === path);
    if (!listener) throw new Error(`no listener for ${path}`);
    return listener.cb;
  }
}

class FakeSink implements RoomReaderSink {
  roomsCalls: Array<Array<{ room: string; floor: RoomFloor }>> = [];
  events: Array<{ room: string; event: RoomEvent }> = [];
  states: CloudSourceState[] = [];

  onRooms(rooms: Array<{ room: string; floor: RoomFloor }>): void {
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

function roomDoc(room: string, floor: string = "PREFER_ON_DEVICE"): Record<string, unknown> {
  return { room, floor, last_lamport: 0, updated_at: 1 };
}

function ev(room: string, id: string, lamport: number, patch: Record<string, unknown> = {}): Record<string, unknown> {
  return { id, lamport, ts: 1700000000000, room, agent: "w", act: "step", text: `t-${id}`, ...patch };
}

async function flush(): Promise<void> {
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
}

function startWs(port: FakePort, reader: ReturnType<typeof setup>["reader"], rooms: string[]): void {
  reader.startWorkspace(UID);
  port.emit(cloudPaths.rooms(UID), rooms.map((r) => roomDoc(r)));
}

describe("workspace edges", () => {
  it("keeps only PREFER_ON_DEVICE rooms with a valid name and listens to those alone", () => {
    const { port, sink, reader } = setup();
    reader.startWorkspace(UID);
    port.emit(cloudPaths.rooms(UID), [
      roomDoc("alpha"),
      roomDoc("private", "ONLY_ON_DEVICE"),
      roomDoc("mystery", "SOMETHING_ELSE"),
      roomDoc("Bad Room"),
    ]);
    expect(sink.roomsCalls.at(-1)).toEqual([{ room: "alpha", floor: "PREFER_ON_DEVICE" }]);
    expect(reader.state()).toEqual({ kind: "live", rooms: ["alpha"] });
    expect(port.registrations(cloudPaths.roomEvents(UID, "alpha"))).toBe(1);
    expect(port.registrations(cloudPaths.roomEvents(UID, "private"))).toBe(0);
    expect(port.registrations(cloudPaths.roomEvents(UID, "mystery"))).toBe(0);
  });

  it("sorts one snapshot by lamport whatever the document order", () => {
    const { port, sink, reader } = setup();
    startWs(port, reader, ["alpha"]);
    port.emit(cloudPaths.roomEvents(UID, "alpha"), [
      ev("alpha", "e3", 3),
      ev("alpha", "e1", 1),
      ev("alpha", "e2", 2),
    ]);
    expect(sink.ids()).toEqual(["e1", "e2", "e3"]);
  });

  it("sorts each snapshot on its own instead of re-sorting across snapshots", () => {
    const { port, sink, reader } = setup();
    startWs(port, reader, ["alpha"]);
    const eventsPath = cloudPaths.roomEvents(UID, "alpha");
    port.emit(eventsPath, [ev("alpha", "e5", 5)]);
    port.emit(eventsPath, [ev("alpha", "e2", 2), ev("alpha", "e1", 1)]);
    expect(sink.ids()).toEqual(["e5", "e1", "e2"]);
  });

  it("delivers an id once even when later snapshots repeat it with another lamport", () => {
    const { port, sink, reader } = setup();
    startWs(port, reader, ["alpha"]);
    const eventsPath = cloudPaths.roomEvents(UID, "alpha");
    port.emit(eventsPath, [ev("alpha", "e1", 1), ev("alpha", "e1", 1)]);
    port.emit(eventsPath, [ev("alpha", "e1", 7), ev("alpha", "e2", 2)]);
    expect(sink.ids()).toEqual(["e1", "e2"]);
  });

  it("skips malformed documents without throwing and logs each bad key once", () => {
    const { port, sink, logs, reader } = setup();
    startWs(port, reader, ["alpha"]);
    const docs: Docs = [
      { lamport: 1, ts: 1, room: "alpha", agent: "w", act: "step", text: "no id" },
      ev("alpha", "bad id", 2),
      ev("alpha", "e-lam", 3, { lamport: "3" }),
      ev("alpha", "e-room", 4, { room: "beta" }),
      ev("alpha", "e-act", 5, { act: "dance" }),
      ev("alpha", "e-text", 6, { text: 42 }),
      ev("alpha", "e-agent", 7, { agent: "" }),
      ev("alpha", "e-ok", 8),
    ];
    expect(() => port.emit(cloudPaths.roomEvents(UID, "alpha"), docs)).not.toThrow();
    expect(sink.ids()).toEqual(["e-ok"]);
    expect(logs).toHaveLength(7);
    expect(logs.every((l) => l.startsWith("room_reader: skipping invalid event doc alpha:"))).toBe(true);
    expect(logs.some((l) => l.includes("alpha:<no-id>"))).toBe(true);
  });

  it("logs one line for several id-less documents, since the log key is the id", () => {
    const { port, sink, logs, reader } = setup();
    startWs(port, reader, ["alpha"]);
    port.emit(cloudPaths.roomEvents(UID, "alpha"), [{ lamport: 1 }, { lamport: 2 }]);
    expect(logs).toHaveLength(1);
    expect(sink.ids()).toEqual([]);
    expect(reader.state()).toEqual({ kind: "live", rooms: ["alpha"] });
  });

  it("turns a rooms listener error into an error state with the same code", () => {
    const { port, sink, reader } = setup();
    reader.startWorkspace(UID);
    port.emitError(cloudPaths.rooms(UID), "permission-denied");
    expect(reader.state()).toEqual({ kind: "error", code: "permission-denied" });
    expect(sink.states).toEqual([
      { kind: "loading" },
      { kind: "error", code: "permission-denied" },
    ]);
  });

  it("turns an events listener error into an error state with the same code", () => {
    const { port, sink, reader } = setup();
    startWs(port, reader, ["alpha"]);
    port.emitError(cloudPaths.roomEvents(UID, "alpha"), "unavailable");
    expect(reader.state()).toEqual({ kind: "error", code: "unavailable" });
    expect(sink.states.at(-1)).toEqual({ kind: "error", code: "unavailable" });
  });

  it("stop() unsubscribes, returns to idle and ignores late snapshots", () => {
    const { port, sink, reader } = setup();
    startWs(port, reader, ["alpha"]);
    const eventsPath = cloudPaths.roomEvents(UID, "alpha");
    const staleEvents = port.staleCb(eventsPath);
    const staleRooms = port.staleCb(cloudPaths.rooms(UID));
    port.emit(eventsPath, [ev("alpha", "e1", 1)]);

    reader.stop();
    expect(reader.state()).toEqual({ kind: "idle" });
    expect(port.active(eventsPath)).toBeUndefined();
    expect(port.active(cloudPaths.rooms(UID))).toBeUndefined();

    staleEvents([ev("alpha", "e2", 2)]);
    staleRooms([roomDoc("beta")]);
    expect(sink.ids()).toEqual(["e1"]);
    expect(sink.roomsCalls).toHaveLength(1);
    expect(reader.state()).toEqual({ kind: "idle" });
  });

  it("re-delivers the same event after stop() clears the emitted ids", () => {
    const { port, sink, reader } = setup();
    startWs(port, reader, ["alpha"]);
    const eventsPath = cloudPaths.roomEvents(UID, "alpha");
    port.emit(eventsPath, [ev("alpha", "e1", 1)]);

    reader.stop();
    startWs(port, reader, ["alpha"]);
    port.emit(eventsPath, [ev("alpha", "e1", 1)]);

    expect(sink.ids()).toEqual(["e1", "e1"]);
  });
});

describe("share edges", () => {
  it("startShare replaces the workspace listeners and ignores the old rooms snapshot", async () => {
    const { port, sink, reader } = setup();
    startWs(port, reader, ["alpha"]);
    const staleRooms = port.staleCb(cloudPaths.rooms(UID));
    port.shareDoc = { owner_uid: "owner", room: "shared", created_at: 1, revoked: false };

    reader.startShare(SHARE);
    expect(reader.state()).toEqual({ kind: "loading" });
    await flush();

    expect(port.getDocCalls).toEqual([cloudPaths.share(SHARE)]);
    expect(port.active(cloudPaths.rooms(UID))).toBeUndefined();
    expect(port.active(cloudPaths.roomEvents(UID, "alpha"))).toBeUndefined();
    expect(port.registrations(cloudPaths.shareEvents(SHARE))).toBe(1);
    expect(sink.roomsCalls.at(-1)).toEqual([{ room: "shared", floor: "PREFER_ON_DEVICE" }]);
    expect(reader.state()).toEqual({ kind: "live", rooms: ["shared"] });

    staleRooms([roomDoc("beta")]);
    expect(reader.state()).toEqual({ kind: "live", rooms: ["shared"] });
    expect(sink.roomsCalls).toHaveLength(2);

    port.emit(cloudPaths.shareEvents(SHARE), [ev("shared", "s1", 1)]);
    expect(sink.ids()).toEqual(["s1"]);
  });

  it("rejects a malformed share id before reading anything", () => {
    const { port, sink, reader } = setup();
    reader.startShare("short");
    expect(reader.state()).toEqual({ kind: "error", code: "bad_share" });
    expect(sink.states).toEqual([{ kind: "error", code: "bad_share" }]);
    expect(port.getDocCalls).toEqual([]);
  });

  it("reports share_revoked for a revoked share and never listens to its events", async () => {
    const { port, sink, reader } = setup();
    port.shareDoc = { owner_uid: "owner", room: "shared", created_at: 1, revoked: true };

    reader.startShare(SHARE);
    await flush();

    expect(reader.state()).toEqual({ kind: "error", code: "share_revoked" });
    expect(sink.roomsCalls).toEqual([]);
    expect(port.registrations(cloudPaths.shareEvents(SHARE))).toBe(0);
  });

  it("reports share_not_found when the share document is absent", async () => {
    const { port, reader } = setup();
    reader.startShare(SHARE);
    await flush();
    expect(reader.state()).toEqual({ kind: "error", code: "share_not_found" });
  });

  it("surfaces a failing share read with the code it carries", async () => {
    const { port, reader } = setup();
    port.shareError = { code: "unavailable" };

    reader.startShare(SHARE);
    await flush();

    expect(reader.state()).toEqual({ kind: "error", code: "unavailable" });
    expect(port.getDocCalls).toEqual([cloudPaths.share(SHARE)]);
  });
});
