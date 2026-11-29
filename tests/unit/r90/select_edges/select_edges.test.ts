import { describe, expect, it, vi } from "vitest";
import {
  HELLO_TIMEOUT_MS,
  SHARE_ALPHABET,
  authEmulatorFromEnv,
  authEmulatorUrl,
  createRoomIngestion,
  generateShareId,
  isShareId,
  loadShareId,
  parseEmulatorTarget,
  saveShareId,
  selectRoomSource,
  shareIdFromSearch,
  shareStorageKey,
  shouldStartReader,
  type EmulatorTarget,
  type IngestOutcome,
  type ReaderGateInput,
  type ShareStorage,
  type SourceSelectInput,
} from "../../../../src/cloud/source_select";
import type { RoomFloor, RoomSource } from "../../../../src/cloud/types";

/** A `?share=` id: exactly 20 characters from A-Za-z0-9. */
const SHARE_ID = "a1234567890123456789";
const SHARE_ROOM = "team-room";
const FLOOR: RoomFloor = "PREFER_ON_DEVICE";
const SIGNED_IN = { isAnonymous: false };
const ANONYMOUS = { isAnonymous: true };
type KnownOutcome = Exclude<IngestOutcome, "unknown-room">;

/** Neutral input: no share, no extension, no reader, signed out, past the hello window. */
function sourceInput(patch: Partial<SourceSelectInput> = {}): SourceSelectInput {
  return {
    shareRoom: null,
    extensionConnected: false,
    readerLive: false,
    cloudRoomCount: 0,
    user: null,
    elapsedMs: HELLO_TIMEOUT_MS,
    ...patch,
  };
}

/** Neutral gate input: a real build, signed in, no share, no claim, link reachable. */
function gateInput(patch: Partial<ReaderGateInput> = {}): ReaderGateInput {
  return {
    wireReal: true,
    hasUser: true,
    shareMode: false,
    extensionConnected: false,
    helloArrived: false,
    linkUnreachable: false,
    elapsedMs: HELLO_TIMEOUT_MS,
    ...patch,
  };
}

/** Deterministic stand-in for `crypto.getRandomValues`: cycles through `values`. */
function byteSource(values: readonly number[]): {
  fn: (buf: Uint8Array<ArrayBuffer>) => Uint8Array<ArrayBuffer>;
  calls: () => number;
} {
  let cursor = 0;
  let calls = 0;
  return {
    calls: () => calls,
    fn: (buf) => {
      calls += 1;
      const out = new Uint8Array(buf.length);
      for (let i = 0; i < out.length; i += 1) {
        out[i] = values[cursor % values.length]!;
        cursor += 1;
      }
      return out;
    },
  };
}

function memoryStorage(initial: Record<string, string> = {}): {
  data: Map<string, string>;
  writes: Array<[string, string | null]>;
  storage: ShareStorage;
} {
  const data = new Map<string, string>(Object.entries(initial));
  const writes: Array<[string, string | null]> = [];
  return {
    data,
    writes,
    storage: {
      getItem: (key: string) => data.get(key) ?? null,
      setItem: (key: string, value: string) => {
        data.set(key, value);
        writes.push([key, value]);
      },
      removeItem: (key: string) => {
        data.delete(key);
        writes.push([key, null]);
      },
    },
  };
}

describe("selectRoomSource", () => {
  it.each<[string, Partial<SourceSelectInput>]>([
    ["an extension link plus a live reader with rooms", { extensionConnected: true, readerLive: true, cloudRoomCount: 4, user: SIGNED_IN, elapsedMs: 0 }],
    ["nothing else at all, inside the hello window", { elapsedMs: 0 }],
    ["an anonymous user", { user: ANONYMOUS, elapsedMs: 0 }],
    ["a long-settled signed-in page with no rooms", { user: SIGNED_IN, elapsedMs: HELLO_TIMEOUT_MS * 10 }],
  ])("gives the share link precedence over every other source: %s", (_label, patch) => {
    expect(selectRoomSource(sourceInput({ shareRoom: SHARE_ROOM, ...patch }))).toEqual({ kind: "share", room: SHARE_ROOM });
  });

  it("treats an empty shareRoom as no share at all", () => {
    expect(selectRoomSource(sourceInput({ shareRoom: "" }))).toEqual({ kind: "none", reason: "no_extension_signed_out" });
    expect(selectRoomSource(sourceInput({ shareRoom: "", extensionConnected: true }))).toEqual({ kind: "extension" });
    expect(selectRoomSource(sourceInput({ shareRoom: "", elapsedMs: 0 }))).toEqual({ kind: "none", reason: "connecting" });
  });

  it.each<[string, Partial<SourceSelectInput>]>([
    ["a live reader with rooms and a signed-in user", { readerLive: true, cloudRoomCount: 2, user: SIGNED_IN }],
    ["a live reader before the hello window closes", { readerLive: true, cloudRoomCount: 1, user: SIGNED_IN, elapsedMs: 10 }],
    ["a signed-out page with no reader", {}],
  ])("reports the extension link whenever it is connected: %s", (_label, patch) => {
    expect(selectRoomSource(sourceInput({ extensionConnected: true, ...patch }))).toEqual({ kind: "extension" });
  });

  it.each<[string, Partial<SourceSelectInput>, RoomSource]>([
    ["signed-in user, live reader, rooms present", { readerLive: true, cloudRoomCount: 2, user: SIGNED_IN }, { kind: "cloud", signedIn: true }],
    ["same page before the hello window closes", { readerLive: true, cloudRoomCount: 1, user: SIGNED_IN, elapsedMs: 0 }, { kind: "cloud", signedIn: true }],
    ["signed-out page still reads the cloud, unsigned", { readerLive: true, cloudRoomCount: 3, user: null }, { kind: "cloud", signedIn: false }],
    ["anonymous user reads the cloud, unsigned", { readerLive: true, cloudRoomCount: 3, user: ANONYMOUS }, { kind: "cloud", signedIn: false }],
    ["reader not live", { readerLive: false, cloudRoomCount: 3, user: SIGNED_IN }, { kind: "none", reason: "no_extension_no_rooms" }],
    ["live reader with zero rooms", { readerLive: true, cloudRoomCount: 0, user: SIGNED_IN }, { kind: "none", reason: "no_extension_no_rooms" }],
    ["live reader with zero rooms, signed out", { readerLive: true, cloudRoomCount: 0, user: null }, { kind: "none", reason: "no_extension_signed_out" }],
  ])("needs a live reader and at least one room for cloud: %s", (_label, patch, expected) => {
    expect(selectRoomSource(sourceInput(patch))).toEqual(expected);
  });

  it("stays connecting strictly inside the hello window, whatever the auth state", () => {
    expect(selectRoomSource(sourceInput({ elapsedMs: 0, user: null }))).toEqual({ kind: "none", reason: "connecting" });
    expect(selectRoomSource(sourceInput({ elapsedMs: 0, user: SIGNED_IN }))).toEqual({ kind: "none", reason: "connecting" });
    expect(selectRoomSource(sourceInput({ elapsedMs: HELLO_TIMEOUT_MS - 1, user: null }))).toEqual({ kind: "none", reason: "connecting" });
    expect(selectRoomSource(sourceInput({ elapsedMs: HELLO_TIMEOUT_MS - 1, readerLive: true, cloudRoomCount: 0, user: SIGNED_IN }))).toEqual({ kind: "none", reason: "connecting" });
  });

  it("stops waiting at exactly HELLO_TIMEOUT_MS and picks the reason from auth", () => {
    expect(HELLO_TIMEOUT_MS).toBe(4000);
    expect(selectRoomSource(sourceInput({ elapsedMs: HELLO_TIMEOUT_MS, user: null }))).toEqual({ kind: "none", reason: "no_extension_signed_out" });
    expect(selectRoomSource(sourceInput({ elapsedMs: HELLO_TIMEOUT_MS, user: ANONYMOUS }))).toEqual({ kind: "none", reason: "no_extension_signed_out" });
    expect(selectRoomSource(sourceInput({ elapsedMs: HELLO_TIMEOUT_MS, user: SIGNED_IN }))).toEqual({ kind: "none", reason: "no_extension_no_rooms" });
  });

  it("keeps cloud through a sign-out but flips signedIn, then leaves cloud once the reader stops", () => {
    const live = sourceInput({ readerLive: true, cloudRoomCount: 2, user: SIGNED_IN, elapsedMs: 9000 });
    expect(selectRoomSource(live)).toEqual({ kind: "cloud", signedIn: true });
    expect(selectRoomSource({ ...live, user: null })).toEqual({ kind: "cloud", signedIn: false });
    expect(selectRoomSource({ ...live, user: ANONYMOUS })).toEqual({ kind: "cloud", signedIn: false });
    expect(selectRoomSource({ ...live, user: null, readerLive: false, cloudRoomCount: 0 })).toEqual({ kind: "none", reason: "no_extension_signed_out" });
  });

  it("leaves cloud when the reader drops and returns when it is live again", () => {
    const live = sourceInput({ readerLive: true, cloudRoomCount: 1, user: SIGNED_IN, elapsedMs: 9000 });
    expect(selectRoomSource(live)).toEqual({ kind: "cloud", signedIn: true });
    // A reader error has no representation of its own here: it arrives as readerLive === false.
    expect(selectRoomSource({ ...live, readerLive: false })).toEqual({ kind: "none", reason: "no_extension_no_rooms" });
    expect(selectRoomSource({ ...live, readerLive: false, elapsedMs: 100 })).toEqual({ kind: "none", reason: "connecting" });
    expect(selectRoomSource(live)).toEqual({ kind: "cloud", signedIn: true });
    expect(selectRoomSource({ ...live, cloudRoomCount: 0 })).toEqual({ kind: "none", reason: "no_extension_no_rooms" });
  });

  it("switches to the extension mid-session and back to cloud when it disconnects", () => {
    const reading = sourceInput({ readerLive: true, cloudRoomCount: 2, user: SIGNED_IN, elapsedMs: 9000 });
    expect(selectRoomSource(reading)).toEqual({ kind: "cloud", signedIn: true });
    expect(selectRoomSource({ ...reading, extensionConnected: true })).toEqual({ kind: "extension" });
    expect(selectRoomSource(reading)).toEqual({ kind: "cloud", signedIn: true });
    expect(selectRoomSource({ ...reading, extensionConnected: true, shareRoom: SHARE_ROOM })).toEqual({ kind: "share", room: SHARE_ROOM });
  });

  it("is idempotent and never mutates its input", () => {
    const inputs: SourceSelectInput[] = [
      sourceInput({ shareRoom: SHARE_ROOM, extensionConnected: true, readerLive: true, cloudRoomCount: 9 }),
      sourceInput({ extensionConnected: true }),
      sourceInput({ readerLive: true, cloudRoomCount: 1, user: SIGNED_IN }),
      sourceInput({ elapsedMs: 0 }),
      sourceInput({ user: null }),
      sourceInput({ user: SIGNED_IN }),
      sourceInput({ readerLive: true, cloudRoomCount: 1, user: ANONYMOUS }),
    ];
    for (const input of inputs) {
      const frozen = Object.freeze({
        ...input,
        user: input.user === null ? null : Object.freeze({ ...input.user }),
      });
      const before = JSON.parse(JSON.stringify(frozen));
      const first = selectRoomSource(frozen);
      const second = selectRoomSource(frozen);
      expect(second).toEqual(first);
      expect(frozen).toEqual(before);
    }
  });
});

describe("shouldStartReader", () => {
  it.each<[string, Partial<ReaderGateInput>, boolean]>([
    ["every gate open", {}, true],
    ["build is not wired for real Firestore", { wireReal: false }, false],
    ["no signed-in user", { hasUser: false }, false],
    ["share link mode", { shareMode: true }, false],
    ["no user and share mode at once", { hasUser: false, shareMode: true }, false],
  ])("answers %s", (_label, patch, expected) => {
    expect(shouldStartReader(gateInput(patch))).toBe(expected);
  });

  it("never starts the reader while the extension claims the page", () => {
    expect(shouldStartReader(gateInput({ linkUnreachable: true, elapsedMs: 60000, extensionConnected: true }))).toBe(false);
    expect(shouldStartReader(gateInput({ linkUnreachable: true, elapsedMs: 60000, helloArrived: true }))).toBe(false);
    expect(shouldStartReader(gateInput({ linkUnreachable: true, elapsedMs: 60000 }))).toBe(true);
  });

  it("opens at exactly HELLO_TIMEOUT_MS or as soon as the link is unreachable", () => {
    expect(shouldStartReader(gateInput({ elapsedMs: HELLO_TIMEOUT_MS - 1 }))).toBe(false);
    expect(shouldStartReader(gateInput({ elapsedMs: HELLO_TIMEOUT_MS }))).toBe(true);
    expect(shouldStartReader(gateInput({ elapsedMs: 0, linkUnreachable: true }))).toBe(true);
    expect(shouldStartReader(gateInput({ elapsedMs: 0, linkUnreachable: false }))).toBe(false);
  });
});

describe("createRoomIngestion", () => {
  it("short-circuits an unknown room before anything else runs", () => {
    const event = { id: "ev-1" };
    const deps = {
      ingestChecked: vi.fn(() => "accepted" as const),
      isRoomKnown: vi.fn(() => false),
      onAccepted: vi.fn(),
      onInvalid: vi.fn(),
      onAfter: vi.fn(),
    };
    expect(createRoomIngestion(deps)("ghost", FLOOR, event, "extension")).toBe("unknown-room");
    expect(deps.isRoomKnown).toHaveBeenCalledWith("ghost");
    expect(deps.ingestChecked).not.toHaveBeenCalled();
    expect(deps.onAccepted).not.toHaveBeenCalled();
    expect(deps.onInvalid).not.toHaveBeenCalled();
    expect(deps.onAfter).not.toHaveBeenCalled();
  });

  it.each<[KnownOutcome, boolean, boolean]>([
    ["accepted", true, false],
    ["duplicate", false, false],
    ["invalid", false, true],
  ])("routes %s to its hooks and always reports it to onAfter", (outcome, accepted, invalid) => {
    const event = { id: "ev-1", lamport: 1 };
    const deps = {
      ingestChecked: vi.fn(() => outcome),
      isRoomKnown: vi.fn(() => true),
      onAccepted: vi.fn(),
      onInvalid: vi.fn(),
      onAfter: vi.fn(),
    };
    expect(createRoomIngestion(deps)("demo", FLOOR, event, "cloud")).toBe(outcome);
    expect(deps.ingestChecked).toHaveBeenCalledTimes(1);
    if (accepted) expect(deps.onAccepted).toHaveBeenCalledWith("demo", FLOOR, event, "cloud");
    else expect(deps.onAccepted).not.toHaveBeenCalled();
    if (invalid) expect(deps.onInvalid).toHaveBeenCalledWith("demo", FLOOR, event, "cloud");
    else expect(deps.onInvalid).not.toHaveBeenCalled();
    expect(deps.onAfter).toHaveBeenCalledWith("demo", FLOOR, event, outcome, "cloud");
  });

  it("runs without any optional callback and reports the same outcome each time", () => {
    const ingest = createRoomIngestion({ ingestChecked: () => "duplicate", isRoomKnown: () => true });
    expect(ingest("demo", FLOOR, { id: "ev-1" }, "extension")).toBe("duplicate");
    expect(ingest("demo", FLOOR, { id: "ev-1" }, "extension")).toBe("duplicate");
  });
});

describe("emulator targets", () => {
  it.each<[string, string | undefined, EmulatorTarget | undefined]>([
    ["undefined", undefined, undefined],
    ["empty string", "", undefined],
    ["no colon at all", "127.0.0.1", undefined],
    ["colon first", ":8187", undefined],
    ["colon last", "127.0.0.1:", undefined],
    ["plain loopback", "127.0.0.1:8187", { host: "127.0.0.1", port: 8187 }],
    ["localhost", "localhost:9099", { host: "localhost", port: 9099 }],
    ["padding and upper case", "  LOCALHOST:9099  ", { host: "localhost", port: 9099 }],
    ["padding around the port", "127.0.0.1: 8187", { host: "127.0.0.1", port: 8187 }],
    ["upper port bound", "127.0.0.1:65535", { host: "127.0.0.1", port: 65535 }],
    ["leading zeros are a number", "127.0.0.1:08080", { host: "127.0.0.1", port: 8080 }],
    ["port above the bound", "127.0.0.1:65536", undefined],
    ["port zero", "127.0.0.1:0", undefined],
    ["non-numeric port", "127.0.0.1:abc", undefined],
    ["not a loopback host", "0.0.0.0:8187", undefined],
    ["IPv6 literal is not in the loopback list", "[::1]:8187", undefined],
    ["last colon splits, so the host fails", "127.0.0.1:80:90", undefined],
  ])("parseEmulatorTarget: %s", (_label, raw, expected) => {
    expect(parseEmulatorTarget(raw)).toEqual(expected);
  });

  it("reads VITE_AUTH_EMULATOR from a build-time env record and renders its URL", () => {
    expect(authEmulatorFromEnv({})).toBeUndefined();
    expect(authEmulatorFromEnv({ VITE_AUTH_EMULATOR: undefined })).toBeUndefined();
    expect(authEmulatorFromEnv({ VITE_AUTH_EMULATOR: "127.0.0.1:9099" })).toEqual({ host: "127.0.0.1", port: 9099 });
    expect(authEmulatorFromEnv({ VITE_AUTH_EMULATOR: "localhost:9099" })).toEqual({ host: "localhost", port: 9099 });
    expect(authEmulatorFromEnv({ VITE_AUTH_EMULATOR: "example.com:9099" })).toBeUndefined();
    expect(authEmulatorUrl({ host: "127.0.0.1", port: 9099 })).toBe("http://127.0.0.1:9099");
  });
});

describe("share ids", () => {
  it("builds a 20-character id by modulo 62 and skips bytes at or above 248", () => {
    expect(SHARE_ALPHABET).toHaveLength(62);
    for (const byte of [0, 1, 60, 61, 62, 63, 123]) {
      const symbol = SHARE_ALPHABET.charAt(byte % SHARE_ALPHABET.length);
      expect(generateShareId(byteSource([byte]).fn)).toBe(symbol.repeat(20));
    }
    const mixed = byteSource([248, 0]);
    expect(generateShareId(mixed.fn)).toBe("A".repeat(20));
    expect(mixed.calls()).toBeGreaterThan(1);
    expect(isShareId(generateShareId())).toBe(true);
  });

  it("rejects a random source that returns no bytes", () => {
    const empty = (_buf: Uint8Array<ArrayBuffer>): Uint8Array<ArrayBuffer> => new Uint8Array(0);
    expect(() => generateShareId(empty)).toThrow("random source returned no bytes");
  });

  it.each<[string, unknown, boolean]>([
    ["20 alphanumerics", SHARE_ID, true],
    ["19 characters", "a123456789012345678", false],
    ["21 characters", "a12345678901234567890", false],
    ["a dash inside", "a123456789012345678-", false],
    ["a trailing space", "a1234567890123456789 ", false],
    ["a number", 12345, false],
    ["null", null, false],
    ["undefined", undefined, false],
  ])("isShareId accepts only the 20-character shape: %s", (_label, value, expected) => {
    expect(isShareId(value)).toBe(expected);
  });

  it.each<[string, string, string | null]>([
    ["query with a leading question mark", `?share=${SHARE_ID}`, SHARE_ID],
    ["query without the question mark", `share=${SHARE_ID}`, SHARE_ID],
    ["share after another param", `?room=demo&share=${SHARE_ID}`, SHARE_ID],
    ["share before another param", `?share=${SHARE_ID}&room=demo`, SHARE_ID],
    ["empty search", "", null],
    ["empty value", "?share=", null],
    ["too short", "?share=short", null],
    ["no share param", "?room=demo", null],
    ["first value wins, and it is invalid", `?share=short&share=${SHARE_ID}`, null],
  ])("shareIdFromSearch: %s", (_label, search, expected) => {
    expect(shareIdFromSearch(search)).toBe(expected);
  });

  it("keys per room and round-trips through storage, tolerating absent or throwing storage", () => {
    expect(shareStorageKey("demo")).toBe("tasklight:share:demo");

    const { storage, writes, data } = memoryStorage();
    expect(loadShareId(null, "demo")).toBeNull();
    expect(loadShareId(storage, "demo")).toBeNull();
    saveShareId(storage, "demo", SHARE_ID);
    expect(writes).toEqual([["tasklight:share:demo", SHARE_ID]]);
    expect(data.get("tasklight:share:demo")).toBe(SHARE_ID);
    expect(loadShareId(storage, "demo")).toBe(SHARE_ID);
    saveShareId(storage, "demo", null);
    expect(writes.at(-1)).toEqual(["tasklight:share:demo", null]);
    expect(loadShareId(storage, "demo")).toBeNull();

    const stale = memoryStorage({ "tasklight:share:demo": "short" });
    expect(loadShareId(stale.storage, "demo")).toBeNull();

    const denied: ShareStorage = {
      getItem: () => {
        throw new Error("denied");
      },
      setItem: () => {
        throw new Error("denied");
      },
      removeItem: () => {
        throw new Error("denied");
      },
    };
    expect(loadShareId(denied, "demo")).toBeNull();
    expect(() => saveShareId(denied, "demo", SHARE_ID)).not.toThrow();
    expect(() => saveShareId(null, "demo", null)).not.toThrow();
  });
});
