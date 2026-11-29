/**
 * Cloud rooms contract: the data shapes, limits and Firestore paths shared by the mirror, the reader and the rules.
 *
 * Data flow:
 *   harness -> bridge (MCP room tools) -> native host -> extension -> page (agent link)
 *     -> RoomMirror -> Firestore workspaces/{uid}/rooms/{room}/events/{eventId}
 *                   -> optional public share shares/{shareId}/events/{eventId}
 *   any signed-in page without the extension -> RoomReader -> the same store ingestion as the extension.
 *
 * Privacy: rooms whose floor is ONLY_ON_DEVICE never leave the device. Evidence paths never leave the device.
 */
import type { RoomEvent } from "../agents/types";

export type RoomFloor = "ONLY_ON_DEVICE" | "PREFER_ON_DEVICE";

/** Firestore document for one room event. Field names are the Firestore field names. */
export interface CloudEventDoc {
  id: string;            // == document id, matches EVENT_ID_RE
  lamport: number;       // int >= 0
  ts: number;            // epoch ms or s as received; number
  room: string;          // == {room} path segment, matches ROOM_RE
  agent: string;         // <= CLOUD_LIMITS.agentChars
  act: RoomEvent["act"];
  text: string;          // <= CLOUD_LIMITS.textChars (truncated by sanitize, never rejected for length)
  re?: string;
  to?: string;
  evidence_count?: number; // evidence paths are dropped; only the count is kept
  plan?: RoomEvent["plan"];
  step?: RoomEvent["step"];
  op?: RoomEvent["op"];
}

/** Firestore document workspaces/{uid}/rooms/{room} (and shares/{shareId} carries room metadata too). */
export interface CloudRoomDoc {
  room: string;
  floor: "PREFER_ON_DEVICE";
  last_lamport: number;
  updated_at: number; // epoch ms
}

/** Firestore document shares/{shareId}. */
export interface CloudShareDoc {
  owner_uid: string;
  room: string;
  created_at: number; // epoch ms
  revoked: boolean;
}

export const CLOUD_LIMITS = {
  textChars: 4000,
  agentChars: 128,
  idChars: 64,
  planSteps: 64,
  stepTextChars: 500,
  opBytes: 60000,       // JSON.stringify(op).length (plan.open ops carry whole plans)
  batchMax: 100,        // writes per batch commit
  queueMax: 2000,       // pending events kept in memory; oldest dropped beyond, counted in stats.dropped
  flushMs: 750,         // debounce between batch commits
  retryMaxMs: 30000,    // exponential backoff ceiling
} as const;

export const EVENT_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
export const ROOM_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
export const SHARE_ID_RE = /^[A-Za-z0-9]{20}$/;

/** Path builders; the only place path strings are formed. */
export const cloudPaths = {
  room: (uid: string, room: string) => `workspaces/${uid}/rooms/${room}`,
  roomEvents: (uid: string, room: string) => `workspaces/${uid}/rooms/${room}/events`,
  rooms: (uid: string) => `workspaces/${uid}/rooms`,
  share: (shareId: string) => `shares/${shareId}`,
  shareEvents: (shareId: string) => `shares/${shareId}/events`,
} as const;

export type Unsubscribe = () => void;

/** Minimal Firestore surface. The real adapter lives in src/cloud/firestore_port.ts; tests use fakes. */
export interface FirestoreRoomPort {
  /** Atomic batch: every write is create-or-overwrite of a full document (set without merge). */
  commit(writes: ReadonlyArray<{ path: string; data: Record<string, unknown> }>): Promise<void>;
  /** Live listener on a collection ordered by `lamport` ascending; delivers the full current list on each change. */
  listenOrdered(collectionPath: string, cb: (docs: Record<string, unknown>[]) => void, onError: (code: string) => void): Unsubscribe;
  /** Live listener on a collection of room docs (no ordering). */
  listenDocs(collectionPath: string, cb: (docs: Record<string, unknown>[]) => void, onError: (code: string) => void): Unsubscribe;
  /** One-shot document read; null when absent. */
  getDoc(path: string): Promise<Record<string, unknown> | null>;
}

export interface MirrorStats { queued: number; written: number; dropped: number; skippedPrivate: number; lastError: string | null }

/** Page side with the extension: copies accepted room events to the cloud. */
export interface RoomMirror {
  /** Called for every event the store accepted from the extension. Never throws. */
  push(event: RoomEvent, floor: RoomFloor): void;
  /** Start or stop mirroring a room into a public share (also back-fills from the in-memory history it was given). */
  setShare(room: string, shareId: string | null): void;
  /** Called when auth changes; null stops writing and keeps the queue. */
  setUid(uid: string | null): void;
  flush(): Promise<void>;
  stats(): MirrorStats;
  dispose(): void;
}

export type CloudSourceState =
  | { kind: "idle" }
  | { kind: "loading" }
  | { kind: "live"; rooms: string[] }
  | { kind: "error"; code: string };

/** Page side without the extension (or a judge on a share link): reads rooms and feeds the store. */
export interface RoomReader {
  /** Listen to every room of the signed-in user. */
  startWorkspace(uid: string): void;
  /** Listen to one public share (no ownership needed). */
  startShare(shareId: string): void;
  stop(): void;
  state(): CloudSourceState;
}

/** Callbacks the reader uses; shaped like the extension link so main.ts reuses one ingestion path. */
export interface RoomReaderSink {
  onRooms(rooms: Array<{ room: string; floor: RoomFloor }>): void; // like room_hello
  onEvent(room: string, event: RoomEvent): void;                    // like room_event; in lamport order, each id once
  onState(state: CloudSourceState): void;
}

/** How the Wall and the Workspaces list explain where rooms come from. Set by hosting/src/main.ts. */
export type RoomSource =
  | { kind: "extension" }                      // live from the local bridge
  | { kind: "cloud"; signedIn: boolean }       // read from the user's cloud rooms
  | { kind: "share"; room: string }            // read-only public share link
  | { kind: "none"; reason: "no_extension_signed_out" | "no_extension_no_rooms" | "connecting" };
