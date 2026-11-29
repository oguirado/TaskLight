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
import { CLOUD_LIMITS, ROOM_RE, SHARE_ID_RE, cloudPaths } from "./types";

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
  let shareProblem: string | null = null;
  let lastOwner: string | null = null;
  // Bumped on every account change; a flush started for an older generation stops after its next await.
  let generation = 0;
  // Shares whose doc this flush read and accepted; only these receive share-event writes.
  let validated = new Set<string>();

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

  /** Thrown inside a flush whose account changed while it awaited; never reported as a failure. */
  class StaleFlush extends Error {}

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

  async function ensureWorkspace(owner: string, guard: () => void): Promise<void> {
    if (workspaceReady.has(owner)) return;
    const path = `workspaces/${owner}`;
    const existing = await port.getDoc(path);
    guard();
    if (existing === null) {
      await port.commit([{ path, data: { name: "personal", members: { [owner]: "owner" } } }]);
      guard();
    }
    workspaceReady.add(owner);
  }

  async function processRevokes(owner: string, guard: () => void): Promise<void> {
    while (revokes.length > 0) {
      const revoke = revokes[0];
      if (!revoke) break;
      const path = cloudPaths.share(revoke.shareId);
      // A setShare during an await may cancel this revoke (re-share) or queue others; only the
      // captured entry is ever acted on or removed.
      const wanted = (): boolean => revokes.includes(revoke)
        && ![...shares.values()].includes(revoke.shareId);
      let cancelled = false;
      try {
        const existing = await port.getDoc(path);
        guard();
        if (!wanted()) cancelled = true;
        // Nothing to revoke when the share was never created, and never another account's share:
        // creating with revoked:true or updating a foreign share is refused by the rules.
        else if (existing !== null && existing["owner_uid"] === owner) {
          // The rules allow exactly four keys on a share doc, so the revoke never blind-copies
          // extra fields the document happens to carry.
          const room = existing["room"];
          const createdAt = existing["created_at"];
          await port.commit([{
            path,
            data: {
              owner_uid: owner,
              room: typeof room === "string" ? room : revoke.room,
              created_at: typeof createdAt === "number" ? createdAt : clock.now(),
              revoked: true,
            },
          }]);
          guard();
        }
      } catch (error) {
        if (error instanceof StaleFlush || !isDenied(error)) throw error;
        // A refused revoke concerns that share only; it never stalls the owner's mirror.
        shareProblem = "share_revoked";
      }
      if (!cancelled && wanted()) {
        shareReady.delete(revoke.shareId);
        validated.delete(revoke.shareId);
        owedShares = owedShares.filter((owed) => owed.shareId !== revoke.shareId);
      }
      revokes = revokes.filter((entry) => entry !== revoke);
    }
  }

  function dropShare(room: string, shareId: string, problem: string): void {
    validated.delete(shareId);
    shares.delete(room);
    dirtyShares.delete(room);
    shareReady.delete(shareId);
    owedShares = owedShares.filter((owed) => owed.shareId !== shareId);
    shareProblem = problem;
  }

  /**
   * Re-validates every share on every flush (another tab or device may have revoked it) and
   * back-fills the rooms marked dirty. A share that is revoked, missing after it was ready,
   * or owned by another account or room is dropped and never receives events.
   */
  function isDenied(error: unknown): boolean {
    return errorText(error).includes("permission-denied");
  }

  async function syncShares(owner: string, guard: () => void): Promise<void> {
    for (const [room, shareId] of [...shares]) {
      const path = cloudPaths.share(shareId);
      // A setShare during an await may revoke or replace this share; then leave it alone.
      const current = (): boolean => shares.get(room) === shareId;
      let existing: Record<string, unknown> | null;
      try {
        existing = await port.getDoc(path);
        guard();
        if (!current()) continue;
        if (existing === null) {
          if (shareReady.has(shareId)) { dropShare(room, shareId, "share_missing"); continue; }
          await port.commit([{
            path,
            data: { owner_uid: owner, room, created_at: clock.now(), revoked: false },
          }]);
          guard();
          if (!current()) continue;
        }
      } catch (error) {
        if (error instanceof StaleFlush || !isDenied(error)) throw error;
        // The rules refused reading or creating this share: drop it, keep the owner's mirror.
        if (current()) dropShare(room, shareId, "share_revoked");
        continue;
      }
      if (existing === null) {
        // Created above.
      } else if (existing["revoked"] === true) {
        dropShare(room, shareId, "share_revoked");
        continue;
      } else if (existing["owner_uid"] !== owner || existing["room"] !== room) {
        dropShare(room, shareId, "share_foreign");
        continue;
      }
      shareReady.add(shareId);
      validated.add(shareId);
    }
    for (const room of [...dirtyShares]) {
      const shareId = shares.get(room);
      if (shareId === undefined) { dirtyShares.delete(room); continue; }
      // Set during this flush (after validation): the next flush validates and back-fills it.
      if (!validated.has(shareId)) continue;
      const history = writtenByRoom.get(room);
      if (history) {
        const shared = shareWritten.get(shareId);
        const todo = [...history.values()]
          .filter((doc) => shared?.has(doc.id) !== true)
          .sort((a, b) => a.lamport - b.lamport);
        for (let i = 0; i < todo.length; i += CLOUD_LIMITS.batchMax) {
          if (shares.get(room) !== shareId || !validated.has(shareId)) break;
          const slice = todo.slice(i, i + CLOUD_LIMITS.batchMax);
          try {
            await port.commit(slice.map((doc) => ({
              path: `${cloudPaths.shareEvents(shareId)}/${doc.id}`,
              data: docData(doc),
            })));
          } catch (error) {
            guard();
            // Revoked or removed between validation and this write: drop the share, keep mirroring.
            if (isDenied(error)) { if (shares.get(room) === shareId) dropShare(room, shareId, "share_revoked"); break; }
            throw error;
          }
          guard();
          for (const doc of slice) markShared(shareId, doc.id);
        }
      }
      if (shares.get(room) === shareId) dirtyShares.delete(room);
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
    const flushGeneration = generation;
    const guard = (): void => {
      if (generation !== flushGeneration || uid !== owner) throw new StaleFlush();
    };
    shareProblem = null;
    validated = new Set<string>();
    try {
      await ensureWorkspace(owner, guard);
      if (blocked) return;
      await processRevokes(owner, guard);
      await syncShares(owner, guard);
      if (blocked) return;

      // Events already written for this uid (queued while signed out) are done.
      if (queue.some((doc) => writtenFor(doc.id, owner))) {
        queue = queue.filter((doc) => !writtenFor(doc.id, owner));
        queuedIds.clear();
        for (const doc of queue) queuedIds.add(doc.id);
      }

      const batch = [...queue].sort((a, b) => a.lamport - b.lamport);
      const writes: PendingWrite[] = [];
      // Owed copies only go to shares that are still live for this account.
      owedShares = owedShares.filter((owed) => shareReady.has(owed.shareId));
      for (const owed of [...owedShares].filter((o) => validated.has(o.shareId)).sort((a, b) => a.doc.lamport - b.doc.lamport)) {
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
        // A share not validated in this flush gets the copy through the next flush's back-fill.
        if (shareId !== undefined && !validated.has(shareId)) dirtyShares.add(doc.room);
        else if (shareId !== undefined && shareWritten.get(shareId)?.has(doc.id) !== true) {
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

      // Workspace writes (events, room docs) commit apart from share copies, so a share the
      // rules refuse can never take the owner's own mirror down with it.
      const own = writes.filter((w) => w.kind !== "share-event");
      const copies = writes.filter((w) => w.kind === "share-event");
      for (let i = 0; i < own.length; i += CLOUD_LIMITS.batchMax) {
        guard();
        const slice = own.slice(i, i + CLOUD_LIMITS.batchMax);
        try {
          await port.commit(slice.map((w) => ({ path: w.path, data: w.data })));
        } catch (error) {
          guard();
          throw error;
        }
        // The account changed while this slice was in flight: its bookkeeping belongs to the
        // old account, so it must not repopulate the state the switch just cleared.
        guard();
        for (const pending of slice) {
          if (pending.kind === "event" && pending.doc) {
            queuedIds.delete(pending.doc.id);
            queue = queue.filter((doc) => doc.id !== pending.doc?.id);
            markWritten(pending.doc, owner);
          } else if (pending.kind === "room" && pending.room !== undefined) {
            dirtyRooms.delete(pending.room);
          }
        }
      }
      const byShare = new Map<string, PendingWrite[]>();
      for (const w of copies) {
        if (!w.shareId) continue;
        const list = byShare.get(w.shareId) ?? [];
        list.push(w);
        byShare.set(w.shareId, list);
      }
      const shareIds = [...byShare.keys()];
      for (let k = 0; k < shareIds.length; k += 1) {
        const shareId = shareIds[k]!;
        const list = byShare.get(shareId) ?? [];
        for (let i = 0; i < list.length; i += CLOUD_LIMITS.batchMax) {
          guard();
          if (!validated.has(shareId)) break;
          const slice = list.slice(i, i + CLOUD_LIMITS.batchMax);
          try {
            await port.commit(slice.map((w) => ({ path: w.path, data: w.data })));
          } catch (error) {
            guard();
            if (isDenied(error)) {
              const room = [...shares].find(([, id]) => id === shareId)?.[0];
              if (room !== undefined) dropShare(room, shareId, "share_revoked");
              else { validated.delete(shareId); shareReady.delete(shareId);
                owedShares = owedShares.filter((owed) => owed.shareId !== shareId); shareProblem = "share_revoked"; }
              break;
            }
            // Transient: the workspace copies landed, so every unsent share copy stays owed.
            for (const sid of shareIds.slice(k)) {
              const rest = sid === shareId ? list.slice(i) : (byShare.get(sid) ?? []);
              for (const pending of rest) {
                if (pending.doc && pending.shareId && !pending.owed) oweShare(pending.shareId, pending.doc);
              }
            }
            throw error;
          }
          guard();
          for (const pending of slice) {
            if (pending.doc && pending.shareId) {
              markShared(pending.shareId, pending.doc.id);
              if (pending.owed) owedShares = owedShares.filter((owed) => owed !== pending.owed);
            }
          }
        }
      }
      lastError = shareProblem;
      backoffMs = CLOUD_LIMITS.flushMs;
      // A share set during this flush still needs its validation and back-fill.
      if (dirtyShares.size > 0) scheduleDebounce();
    } catch (error) {
      if (error instanceof StaleFlush || generation !== flushGeneration) {
        // A later setUid already scheduled the next flush for the new account.
        if (uid !== null && hasWork()) scheduleDebounce();
        return;
      }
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
        // Stops copies already planned in a running flush from reaching the revoked share.
        if (previous !== undefined) validated.delete(previous);
        shares.delete(room);
        dirtyShares.delete(room);
        if (previous !== undefined
          && !revokes.some((revoke) => revoke.shareId === previous)) {
          revokes.push({ room, shareId: previous });
        }
      } else if (!SHARE_ID_RE.test(shareId) || !ROOM_RE.test(room)) {
        // The rules would refuse it; never queue a write that cannot land.
        lastError = "share_invalid";
        return;
      } else {
        // Replacing a share revokes the old one, exactly like setShare(room, null) would.
        const previous = shares.get(room);
        if (previous !== undefined && previous !== shareId) {
          validated.delete(previous);
          if (!revokes.some((revoke) => revoke.shareId === previous)) revokes.push({ room, shareId: previous });
        }
        shares.set(room, shareId);
        dirtyShares.add(room);
        revokes = revokes.filter((revoke) => revoke.shareId !== shareId);
      }
      void flush();
    } catch (error) {
      log(`room mirror: ${errorText(error)}`);
    }
  }

  // Everything below is bound to the account that produced it: the room doc bookkeeping, the
  // write history, the share wiring and the pending share work. Carrying any of it across an
  // account switch would publish one account's rooms under another uid, so a switch starts clean.
  function resetAccountState(): void {
    roomMax.clear();
    dirtyRooms.clear();
    writtenByRoom.clear();
    shares.clear();
    dirtyShares.clear();
    shareReady.clear();
    shareWritten.clear();
    owedShares = [];
    revokes = [];
    shareProblem = null;
    lastError = null;
  }

  function setUid(next: string | null): void {
    const before = uid;
    uid = typeof next === "string" && next.length > 0 ? next : null;
    if (uid !== before) generation += 1;
    // Compare with the last signed-in account, so u1 -> signed out -> u2 also starts clean.
    if (uid !== null && lastOwner !== null && uid !== lastOwner) {
      clearTimer();
      resetAccountState();
    }
    if (uid !== null) lastOwner = uid;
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
