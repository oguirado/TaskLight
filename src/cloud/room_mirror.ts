/**
 * Page-side mirror: copies accepted room events to Firestore through the injected port.
 *
 * Events are sanitized exactly once, queued in memory, and written in lamport order in bounded
 * batches. A private floor never leaves the device, evidence paths never leave the device, and a
 * failed commit keeps its events queued for a backoff retry instead of dropping them silently.
 */
import type { RoomEvent } from "../agents/types";
import { canMirror, toCloudEventDoc } from "./sanitize";
import type {
  CloudEventDoc,
  FirestoreRoomPort,
  MirrorStats,
  RoomFloor,
  RoomMirror,
} from "./types";
import { CLOUD_LIMITS, cloudPaths } from "./types";

export interface RoomMirrorDeps {
  port: FirestoreRoomPort;
  clock: {
    now(): number;
    setTimeout(fn: () => void, ms: number): unknown;
    clearTimeout(id: unknown): void;
  };
  log?: (msg: string) => void;
}

type Write = { path: string; data: Record<string, unknown> };

/** A write plus the bookkeeping to apply when its commit lands. */
interface PendingWrite extends Write {
  kind: "event" | "share-event" | "room";
  doc?: CloudEventDoc;
  shareId?: string;
  owed?: OwedShare;
  room?: string;
}

interface OwedShare { shareId: string; doc: CloudEventDoc }
interface Revoke { room: string; shareId: string }

function errorText(error: unknown): string {
  if (typeof error === "object" && error !== null) {
    const code = (error as Record<string, unknown>)["code"];
    if (typeof code === "string" && code.length > 0) return code;
  }
  if (error instanceof Error && error.message.length > 0) return error.message;
  if (typeof error === "string" && error.length > 0) return error;
  try {
    const text = String(error);
    return text.length > 0 ? text : "unknown";
  } catch {
    return "unknown";
  }
}

function docData(doc: CloudEventDoc): Record<string, unknown> {
  return { ...(doc as unknown as Record<string, unknown>) };
}

export function createRoomMirror(deps: RoomMirrorDeps): RoomMirror {
  const { port, clock } = deps;

  let uid: string | null = null;
  let disposed = false;
  let blocked = false;
  let backoffMs: number = CLOUD_LIMITS.flushMs;
  let timer: unknown = null;
  let timerIsRetry = false;

  let queue: CloudEventDoc[] = [];
  const queuedIds = new Set<string>();
  const writtenByUid = new Map<string, Set<string>>();
  const writtenByRoom = new Map<string, Map<string, CloudEventDoc>>();
  const roomMax = new Map<string, number>();
  const workspaceReady = new Set<string>();
  // Rooms whose room doc has not been confirmed since their events were written: the reader
  // discovers rooms from room docs, so a lost room-doc write must be retried on its own.
  const dirtyRooms = new Set<string>();

  const shares = new Map<string, string>();
  const dirtyShares = new Set<string>();
  const shareReady = new Set<string>();
  const shareWritten = new Map<string, Set<string>>();
  let owedShares: OwedShare[] = [];
  let revokes: Revoke[] = [];

  let written = 0;
  let dropped = 0;
  let skippedPrivate = 0;
  let lastError: string | null = null;

  let chain: Promise<void> = Promise.resolve();

  function log(msg: string): void {
    try { deps.log?.(msg); } catch { /* a logger must never break mirroring */ }
  }

  function writtenFor(id: string, owner: string): boolean {
    return writtenByUid.get(owner)?.has(id) === true;
  }

  function markWritten(doc: CloudEventDoc, owner: string): void {
    let ids = writtenByUid.get(owner);
    if (!ids) { ids = new Set<string>(); writtenByUid.set(owner, ids); }
    if (ids.has(doc.id)) return;
    ids.add(doc.id);
    written += 1;
    let roomDocs = writtenByRoom.get(doc.room);
    if (!roomDocs) { roomDocs = new Map<string, CloudEventDoc>(); writtenByRoom.set(doc.room, roomDocs); }
    roomDocs.set(doc.id, doc);
    if (doc.lamport > (roomMax.get(doc.room) ?? -1)) roomMax.set(doc.room, doc.lamport);
  }

  function markShared(shareId: string, id: string): void {
    let ids = shareWritten.get(shareId);
    if (!ids) { ids = new Set<string>(); shareWritten.set(shareId, ids); }
    ids.add(id);
  }

  function hasWork(): boolean {
    return queue.length > 0 || owedShares.length > 0 || revokes.length > 0 || dirtyShares.size > 0
      || dirtyRooms.size > 0;
  }

  function clearTimer(): void {
    if (timer !== null) {
      try { clock.clearTimeout(timer); } catch { /* stale timer ids are harmless */ }
      timer = null;
      timerIsRetry = false;
    }
  }

  function armTimer(ms: number, isRetry: boolean): void {
    clearTimer();
    timerIsRetry = isRetry;
    timer = clock.setTimeout(() => {
      timer = null;
      timerIsRetry = false;
      void flush();
    }, ms);
  }

  function scheduleDebounce(): void {
    if (disposed || blocked) return;
    if (timer !== null && timerIsRetry) return;
    armTimer(CLOUD_LIMITS.flushMs, false);
  }

  function scheduleRetry(): void {
    if (disposed || blocked || uid === null) return;
    const delay = backoffMs;
    backoffMs = Math.min(backoffMs * 2, CLOUD_LIMITS.retryMaxMs);
    armTimer(delay, true);
  }

  function handleFailure(error: unknown): void {
    lastError = errorText(error);
    log(`room mirror: ${lastError}`);
    if (lastError.includes("permission-denied")) {
      blocked = true;
      clearTimer();
      return;
    }
    scheduleRetry();
  }

  function enqueue(task: () => Promise<void>): Promise<void> {
    const run = chain.then(task, task);
    chain = run.catch(() => undefined);
    return run;
  }

  async function ensureWorkspace(owner: string): Promise<void> {
    if (workspaceReady.has(owner)) return;
    const path = `workspaces/${owner}`;
    const existing = await port.getDoc(path);
    if (existing === null) {
      await port.commit([{ path, data: { name: "personal", members: { [owner]: "owner" } } }]);
    }
    workspaceReady.add(owner);
  }

  async function processRevokes(owner: string): Promise<void> {
    while (revokes.length > 0) {
      const revoke = revokes[0];
      if (!revoke) break;
      const path = cloudPaths.share(revoke.shareId);
      const existing = await port.getDoc(path);
      // A share revoked before it was ever created has nothing to revoke; creating it with
      // revoked:true is refused by the rules and would block mirroring.
      if (existing !== null) await port.commit([{ path, data: { ...existing, revoked: true } }]);
      shareReady.delete(revoke.shareId);
      owedShares = owedShares.filter((owed) => owed.shareId !== revoke.shareId);
      revokes = revokes.slice(1);
    }
  }

  async function syncShares(owner: string): Promise<void> {
    for (const room of [...dirtyShares]) {
      const shareId = shares.get(room);
      if (shareId === undefined) { dirtyShares.delete(room); continue; }
      if (!shareReady.has(shareId)) {
        const path = cloudPaths.share(shareId);
        const existing = await port.getDoc(path);
        if (existing === null) {
          await port.commit([{
            path,
            data: { owner_uid: owner, room, created_at: clock.now(), revoked: false },
          }]);
        }
        shareReady.add(shareId);
      }
      const history = writtenByRoom.get(room);
      if (history) {
        const shared = shareWritten.get(shareId);
        const todo = [...history.values()]
          .filter((doc) => shared?.has(doc.id) !== true)
          .sort((a, b) => a.lamport - b.lamport);
        for (let i = 0; i < todo.length; i += CLOUD_LIMITS.batchMax) {
          const slice = todo.slice(i, i + CLOUD_LIMITS.batchMax);
          await port.commit(slice.map((doc) => ({
            path: `${cloudPaths.shareEvents(shareId)}/${doc.id}`,
            data: docData(doc),
          })));
          for (const doc of slice) markShared(shareId, doc.id);
        }
      }
      dirtyShares.delete(room);
    }
  }

  function oweShare(shareId: string, doc: CloudEventDoc): void {
    if (shareWritten.get(shareId)?.has(doc.id) === true) return;
    if (owedShares.some((owed) => owed.shareId === shareId && owed.doc.id === doc.id)) return;
    owedShares.push({ shareId, doc });
  }

  async function doFlush(): Promise<void> {
    clearTimer();
    const owner = uid;
    if (owner === null || blocked || !hasWork()) return;
    try {
      await ensureWorkspace(owner);
      if (uid !== owner || blocked) return;
      await processRevokes(owner);
      await syncShares(owner);
      if (uid !== owner || blocked) return;

      // Events already written for this uid (queued while signed out) are done.
      if (queue.some((doc) => writtenFor(doc.id, owner))) {
        queue = queue.filter((doc) => !writtenFor(doc.id, owner));
        queuedIds.clear();
        for (const doc of queue) queuedIds.add(doc.id);
      }

      const batch = [...queue].sort((a, b) => a.lamport - b.lamport);
      const writes: PendingWrite[] = [];
      for (const owed of [...owedShares].sort((a, b) => a.doc.lamport - b.doc.lamport)) {
        writes.push({
          kind: "share-event", doc: owed.doc, shareId: owed.shareId, owed,
          path: `${cloudPaths.shareEvents(owed.shareId)}/${owed.doc.id}`,
          data: docData(owed.doc),
        });
      }
      for (const doc of batch) {
        writes.push({
          kind: "event", doc,
          path: `${cloudPaths.roomEvents(owner, doc.room)}/${doc.id}`,
          data: docData(doc),
        });
        const shareId = shares.get(doc.room);
        if (shareId !== undefined && shareWritten.get(shareId)?.has(doc.id) !== true) {
          writes.push({
            kind: "share-event", doc, shareId,
            path: `${cloudPaths.shareEvents(shareId)}/${doc.id}`,
            data: docData(doc),
          });
        }
      }
      const touched = [...new Set([...batch.map((doc) => doc.room), ...dirtyRooms])].sort();
      for (const room of touched) dirtyRooms.add(room);
      for (const room of touched) {
        let last = roomMax.get(room) ?? -1;
        for (const doc of batch) if (doc.room === room && doc.lamport > last) last = doc.lamport;
        if (last < 0) { dirtyRooms.delete(room); continue; }
        writes.push({
          kind: "room", room,
          path: cloudPaths.room(owner, room),
          data: { room, floor: "PREFER_ON_DEVICE", last_lamport: last, updated_at: clock.now() },
        });
      }

      for (let i = 0; i < writes.length; i += CLOUD_LIMITS.batchMax) {
        if (uid !== owner || blocked) return;
        const slice = writes.slice(i, i + CLOUD_LIMITS.batchMax);
        try {
          await port.commit(slice.map((w) => ({ path: w.path, data: w.data })));
        } catch (error) {
          // A share copy whose workspace write already landed stays owed, not lost.
          for (const pending of writes.slice(i)) {
            if (pending.kind === "share-event" && pending.doc && pending.shareId
              && !queuedIds.has(pending.doc.id)) {
              oweShare(pending.shareId, pending.doc);
            }
          }
          throw error;
        }
        for (const pending of slice) {
          if (pending.kind === "event" && pending.doc) {
            queuedIds.delete(pending.doc.id);
            queue = queue.filter((doc) => doc.id !== pending.doc?.id);
            markWritten(pending.doc, owner);
          } else if (pending.kind === "room" && pending.room !== undefined) {
            dirtyRooms.delete(pending.room);
          } else if (pending.kind === "share-event" && pending.doc && pending.shareId) {
            markShared(pending.shareId, pending.doc.id);
            if (pending.owed) owedShares = owedShares.filter((owed) => owed !== pending.owed);
          }
        }
      }
      lastError = null;
      backoffMs = CLOUD_LIMITS.flushMs;
    } catch (error) {
      handleFailure(error);
    }
  }

  function flush(): Promise<void> {
    return enqueue(doFlush);
  }

  function push(event: RoomEvent, floor: RoomFloor): void {
    try {
      if (!canMirror(floor)) { skippedPrivate += 1; return; }
      const doc = toCloudEventDoc(event);
      if (doc === null) { dropped += 1; return; }
      if (queuedIds.has(doc.id)) return;
      if (uid !== null && writtenFor(doc.id, uid)) return;
      while (queue.length >= CLOUD_LIMITS.queueMax) {
        const oldest = queue.shift();
        if (oldest) queuedIds.delete(oldest.id);
        dropped += 1;
      }
      queue.push(doc);
      queuedIds.add(doc.id);
      scheduleDebounce();
    } catch (error) {
      try { log(`room mirror: ${errorText(error)}`); } catch { /* push never throws */ }
    }
  }

  function setShare(room: string, shareId: string | null): void {
    try {
      if (shareId === null) {
        const previous = shares.get(room);
        shares.delete(room);
        dirtyShares.delete(room);
        if (previous !== undefined
          && !revokes.some((revoke) => revoke.shareId === previous)) {
          revokes.push({ room, shareId: previous });
        }
      } else {
        shares.set(room, shareId);
        dirtyShares.add(room);
        revokes = revokes.filter((revoke) => revoke.shareId !== shareId);
      }
      void flush();
    } catch (error) {
      log(`room mirror: ${errorText(error)}`);
    }
  }

  function setUid(next: string | null): void {
    uid = typeof next === "string" && next.length > 0 ? next : null;
    blocked = false;
    backoffMs = CLOUD_LIMITS.flushMs;
    if (uid === null) {
      clearTimer();
      return;
    }
    if (hasWork()) void flush();
  }

  function stats(): MirrorStats {
    return { queued: queue.length, written, dropped, skippedPrivate, lastError };
  }

  function dispose(): void {
    disposed = true;
    clearTimer();
  }

  return { push, setShare, setUid, flush, stats, dispose };
}
