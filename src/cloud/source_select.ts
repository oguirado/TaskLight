/**
 * Pure wiring decisions for the hosted wall (R87 W_WIRE): which room source the
 * views should claim, when the cloud reader may start, share-id handling, the
 * single store-ingestion path shared by extension and cloud frames, and
 * loopback emulator parsing. No DOM, no Firebase, no timers: main.ts supplies
 * the live values and acts on the answers.
 */
import { SHARE_ID_RE } from "./types";
import type { RoomFloor, RoomSource } from "./types";

/** How long the page waits for a `room_hello` before falling back to the cloud. */
export const HELLO_TIMEOUT_MS = 4000;

export const SHARE_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";

/* ------------------------------------------------------------------ */
/* Emulator targets (loopback only, mirroring firestore_port)          */
/* ------------------------------------------------------------------ */

export interface EmulatorTarget { host: string; port: number }

const LOOPBACK_HOSTS: readonly string[] = ["127.0.0.1", "localhost"];

/** Parse a `host:port` emulator value; only loopback hosts are honoured. */
export function parseEmulatorTarget(raw: string | undefined): EmulatorTarget | undefined {
  if (typeof raw !== "string") return undefined;
  const value = raw.trim();
  const separator = value.lastIndexOf(":");
  if (separator <= 0 || separator === value.length - 1) return undefined;
  const host = value.slice(0, separator).trim().toLowerCase();
  const digits = value.slice(separator + 1).trim();
  if (!LOOPBACK_HOSTS.includes(host)) return undefined;
  if (!/^[0-9]+$/.test(digits)) return undefined;
  const port = Number(digits);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) return undefined;
  return { host, port };
}

/** Read `VITE_AUTH_EMULATOR` (loopback host:port) from a build-time env record. */
export function authEmulatorFromEnv(
  env: Record<string, string | undefined>,
): EmulatorTarget | undefined {
  return parseEmulatorTarget(env["VITE_AUTH_EMULATOR"]);
}

export function authEmulatorUrl(target: EmulatorTarget): string {
  return `http://${target.host}:${target.port}`;
}

/* ------------------------------------------------------------------ */
/* Share ids                                                            */
/* ------------------------------------------------------------------ */

type GetRandomValues = (buf: Uint8Array<ArrayBuffer>) => Uint8Array<ArrayBuffer>;

/**
 * A fresh 20-char share id over A-Za-z0-9. Bytes at or above 248 are rejected
 * so the modulo mapping onto 62 symbols stays unbiased.
 */
export function generateShareId(
  getRandomValues: GetRandomValues = (buf) => globalThis.crypto.getRandomValues(buf),
): string {
  let out = "";
  while (out.length < 20) {
    const buf = getRandomValues(new Uint8Array(20 - out.length));
    for (const byte of buf) {
      if (byte >= 248) continue;
      out += SHARE_ALPHABET[byte % SHARE_ALPHABET.length];
      if (out.length === 20) break;
    }
    if (buf.length === 0) throw new Error("random source returned no bytes");
  }
  return out;
}

export function isShareId(value: unknown): value is string {
  return typeof value === "string" && SHARE_ID_RE.test(value);
}

/** The `?share=<20 alnum>` id from a location search string, or null. */
export function shareIdFromSearch(search: string): string | null {
  try {
    const id = new URLSearchParams(search).get("share");
    return isShareId(id) ? id : null;
  } catch {
    return null;
  }
}

/* Per-room persistence of the active share id; storage may throw or be absent. */

export interface ShareStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export function shareStorageKey(room: string): string {
  return `tasklight:share:${room}`;
}

export function loadShareId(storage: ShareStorage | null, room: string): string | null {
  if (storage === null) return null;
  try {
    const id = storage.getItem(shareStorageKey(room));
    return isShareId(id) ? id : null;
  } catch {
    return null;
  }
}

export function saveShareId(storage: ShareStorage | null, room: string, id: string | null): void {
  if (storage === null) return;
  try {
    if (id === null) storage.removeItem(shareStorageKey(room));
    else storage.setItem(shareStorageKey(room), id);
  } catch {
    /* persistence is best-effort; the live share still works */
  }
}

/* ------------------------------------------------------------------ */
/* Room source selection                                                */
/* ------------------------------------------------------------------ */

export interface SourceSelectInput {
  /** The shared room name in share mode once known; null otherwise. */
  shareRoom: string | null;
  extensionConnected: boolean;
  readerLive: boolean;
  cloudRoomCount: number;
  user: { isAnonymous: boolean } | null;
  elapsedMs: number;
}

export function selectRoomSource(input: SourceSelectInput): RoomSource {
  if (input.shareRoom !== null && input.shareRoom !== "") {
    return { kind: "share", room: input.shareRoom };
  }
  if (input.extensionConnected) return { kind: "extension" };
  if (input.readerLive && input.cloudRoomCount > 0) {
    return { kind: "cloud", signedIn: input.user !== null && !input.user.isAnonymous };
  }
  if (input.elapsedMs < HELLO_TIMEOUT_MS) return { kind: "none", reason: "connecting" };
  if (input.user === null || input.user.isAnonymous) {
    return { kind: "none", reason: "no_extension_signed_out" };
  }
  return { kind: "none", reason: "no_extension_no_rooms" };
}

export interface ReaderGateInput {
  wireReal: boolean;
  hasUser: boolean;
  shareMode: boolean;
  extensionConnected: boolean;
  helloArrived: boolean;
  linkUnreachable: boolean;
  elapsedMs: number;
}

/**
 * The workspace reader starts only in a real build for a signed-in page that
 * the extension has not claimed: the link is unreachable, or no hello arrived
 * within HELLO_TIMEOUT_MS of load.
 */
export function shouldStartReader(input: ReaderGateInput): boolean {
  if (!input.wireReal || !input.hasUser || input.shareMode) return false;
  if (input.extensionConnected || input.helloArrived) return false;
  return input.linkUnreachable || input.elapsedMs >= HELLO_TIMEOUT_MS;
}

/* ------------------------------------------------------------------ */
/* Single ingestion path for extension and cloud events                 */
/* ------------------------------------------------------------------ */

export type IngestOrigin = "extension" | "cloud";
export type IngestOutcome = "accepted" | "duplicate" | "invalid" | "unknown-room";

export interface RoomIngestionDeps {
  ingestChecked(event: unknown): "accepted" | "duplicate" | "invalid";
  isRoomKnown(room: string): boolean;
  /** Runs only for events the store accepted; the mirror hooks in here for extension events. */
  onAccepted?(room: string, floor: RoomFloor, event: unknown, origin: IngestOrigin): void;
  onInvalid?(room: string, floor: RoomFloor, event: unknown, origin: IngestOrigin): void;
  /** Runs after every known-room outcome (plan notify + wall refresh in main.ts). */
  onAfter?(room: string, floor: RoomFloor, event: unknown, outcome: Exclude<IngestOutcome, "unknown-room">, origin: IngestOrigin): void;
}

export type RoomIngestion = (
  room: string,
  floor: RoomFloor,
  event: unknown,
  origin: IngestOrigin,
) => IngestOutcome;

/**
 * One ingestion function for both transports: unknown rooms are skipped, the
 * store dedupes by event id, so an event replayed by the extension after the
 * cloud delivered it (or the reverse) lands exactly once.
 */
export function createRoomIngestion(deps: RoomIngestionDeps): RoomIngestion {
  return (room, floor, event, origin) => {
    if (!deps.isRoomKnown(room)) return "unknown-room";
    const outcome = deps.ingestChecked(event);
    if (outcome === "accepted") deps.onAccepted?.(room, floor, event, origin);
    else if (outcome === "invalid") deps.onInvalid?.(room, floor, event, origin);
    deps.onAfter?.(room, floor, event, outcome, origin);
    return outcome;
  };
}
