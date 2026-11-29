/**
 * RoomReader: page side without the extension (and for public share links).
 * Reads cloud rooms through FirestoreRoomPort and feeds the store through
 * RoomReaderSink with the same shape as the extension link: onRooms like a
 * room_hello, then onEvent per event in lamport order, each id once.
 * Every document read is validated with fromCloudEventDoc.
 */
import { fromCloudEventDoc } from "./sanitize";
import {
  cloudPaths,
  ROOM_RE,
  SHARE_ID_RE,
  type CloudSourceState,
  type FirestoreRoomPort,
  type RoomFloor,
  type RoomReader,
  type RoomReaderSink,
  type Unsubscribe,
} from "./types";

const PREFER: RoomFloor = "PREFER_ON_DEVICE";

function sameState(a: CloudSourceState, b: CloudSourceState): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind === "live" && b.kind === "live") {
    return a.rooms.length === b.rooms.length && a.rooms.every((r, i) => r === b.rooms[i]);
  }
  if (a.kind === "error" && b.kind === "error") return a.code === b.code;
  return true;
}

function codeOf(err: unknown): string {
  if (typeof err === "string" && err.length > 0) return err;
  if (typeof err === "object" && err !== null) {
    const code = (err as Record<string, unknown>)["code"];
    if (typeof code === "string" && code.length > 0) return code;
    const message = (err as Record<string, unknown>)["message"];
    if (typeof message === "string" && message.length > 0) return message;
  }
  return "unknown";
}

export function createRoomReader(deps: {
  port: FirestoreRoomPort;
  sink: RoomReaderSink;
  log?: (msg: string) => void;
}): RoomReader {
  const { port, sink } = deps;
  const log = deps.log ?? ((): void => {});

  let current: CloudSourceState = { kind: "idle" };
  let generation = 0;
  let mode: "idle" | "workspace" | "share" = "idle";
  let roomsUnsub: Unsubscribe | null = null;
  const roomUnsubs = new Map<string, Unsubscribe>();
  // Emitted ids survive a restart without stop(); stop() clears them so the
  // next start can refill a fresh store from scratch.
  const emitted = new Map<string, Set<string>>();
  const loggedInvalid = new Set<string>();
  let invalidCount = 0;

  function setState(next: CloudSourceState): void {
    if (sameState(current, next)) return;
    current = next;
    sink.onState(next);
  }

  function mapError(code: string): string {
    return mode === "share" && code === "permission-denied" ? "share_revoked" : code;
  }

  function fail(gen: number, code: string): void {
    if (gen !== generation) return;
    setState({ kind: "error", code: mapError(code) });
  }

  function teardownListeners(): void {
    if (roomsUnsub !== null) {
      roomsUnsub();
      roomsUnsub = null;
    }
    for (const unsub of roomUnsubs.values()) unsub();
    roomUnsubs.clear();
  }

  function deliver(room: string, docs: Record<string, unknown>[]): void {
    let seen = emitted.get(room);
    if (seen === undefined) {
      seen = new Set<string>();
      emitted.set(room, seen);
    }
    const fresh: Array<NonNullable<ReturnType<typeof fromCloudEventDoc>>> = [];
    for (const d of docs) {
      const event = fromCloudEventDoc(d, room);
      if (event === null) {
        invalidCount += 1;
        const rawId = typeof d === "object" && d !== null ? (d as Record<string, unknown>)["id"] : undefined;
        const key = `${room}:${typeof rawId === "string" ? rawId : "<no-id>"}`;
        if (!loggedInvalid.has(key)) {
          loggedInvalid.add(key);
          log(`room_reader: skipping invalid event doc ${key} (invalid so far: ${invalidCount})`);
        }
        continue;
      }
      if (seen.has(event.id)) continue;
      seen.add(event.id);
      fresh.push(event);
    }
    fresh.sort((a, b) => a.lamport - b.lamport);
    for (const event of fresh) sink.onEvent(room, event);
  }

  function listenEvents(gen: number, room: string, collectionPath: string): void {
    const unsub = port.listenOrdered(
      collectionPath,
      (docs) => {
        if (gen !== generation) return;
        deliver(room, docs);
      },
      (code) => fail(gen, code),
    );
    roomUnsubs.set(room, unsub);
  }

  function onRoomsSnapshot(gen: number, uid: string, docs: Record<string, unknown>[]): void {
    if (gen !== generation) return;
    const rooms = new Set<string>();
    for (const d of docs) {
      if (typeof d !== "object" || d === null) continue;
      const room = (d as Record<string, unknown>)["room"];
      const floor = (d as Record<string, unknown>)["floor"];
      if (typeof room === "string" && ROOM_RE.test(room) && floor === PREFER) rooms.add(room);
    }
    const sorted = [...rooms].sort();
    sink.onRooms(sorted.map((room) => ({ room, floor: PREFER })));
    for (const room of sorted) {
      if (!roomUnsubs.has(room)) listenEvents(gen, room, cloudPaths.roomEvents(uid, room));
    }
    for (const [room, unsub] of [...roomUnsubs]) {
      if (!rooms.has(room)) {
        unsub();
        roomUnsubs.delete(room);
      }
    }
    setState({ kind: "live", rooms: sorted });
  }

  return {
    startWorkspace(uid: string): void {
      generation += 1;
      const gen = generation;
      teardownListeners();
      mode = "workspace";
      setState({ kind: "loading" });
      roomsUnsub = port.listenDocs(
        cloudPaths.rooms(uid),
        (docs) => onRoomsSnapshot(gen, uid, docs),
        (code) => fail(gen, code),
      );
    },

    startShare(shareId: string): void {
      generation += 1;
      const gen = generation;
      teardownListeners();
      mode = "share";
      if (!SHARE_ID_RE.test(shareId)) {
        setState({ kind: "error", code: "bad_share" });
        return;
      }
      setState({ kind: "loading" });
      void (async (): Promise<void> => {
        let shareDoc: Record<string, unknown> | null;
        try {
          shareDoc = await port.getDoc(cloudPaths.share(shareId));
        } catch (err) {
          fail(gen, codeOf(err));
          return;
        }
        if (gen !== generation) return;
        if (shareDoc === null) {
          setState({ kind: "error", code: "share_not_found" });
          return;
        }
        if (shareDoc["revoked"] === true) {
          setState({ kind: "error", code: "share_revoked" });
          return;
        }
        const room = shareDoc["room"];
        if (typeof room !== "string" || !ROOM_RE.test(room)) {
          setState({ kind: "error", code: "share_not_found" });
          return;
        }
        sink.onRooms([{ room, floor: PREFER }]);
        listenEvents(gen, room, cloudPaths.shareEvents(shareId));
        setState({ kind: "live", rooms: [room] });
      })();
    },

    stop(): void {
      generation += 1;
      teardownListeners();
      mode = "idle";
      emitted.clear();
      loggedInvalid.clear();
      invalidCount = 0;
      setState({ kind: "idle" });
    },

    state(): CloudSourceState {
      return current;
    },
  };
}
