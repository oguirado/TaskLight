// R87 W_WIRE: pure source-selection, share-id, ingestion and emulator parsing.
import { describe, expect, it, vi } from "vitest";
import { createAgentStore } from "../../../../src/app/agent_store";
import { boot, onGoogleSignIn, resetBootStateForTests } from "../../../../src/app/boot";
import type { FirebasePorts, HostEnv, HybridPort } from "../../../../src/app/types";
import {
  authEmulatorFromEnv,
  createRoomIngestion,
  generateShareId,
  loadShareId,
  parseEmulatorTarget,
  saveShareId,
  selectRoomSource,
  shareIdFromSearch,
  shouldStartReader,
  HELLO_TIMEOUT_MS,
} from "../../../../src/cloud/source_select";
import { SHARE_ID_RE } from "../../../../src/cloud/types";

const ev = (id: string, lamport: number) => ({
  id, lamport, ts: 1700000000000, room: "demo", agent: "alice", act: "open", text: "hi",
});

describe("selectRoomSource", () => {
  const base = {
    shareRoom: null, extensionConnected: false, readerLive: false,
    cloudRoomCount: 0, user: null as { isAnonymous: boolean } | null, elapsedMs: 0,
  };
  it("share wins over everything", () => {
    expect(selectRoomSource({ ...base, shareRoom: "demo", extensionConnected: true }))
      .toEqual({ kind: "share", room: "demo" });
  });
  it("extension connected wins over cloud", () => {
    expect(selectRoomSource({ ...base, extensionConnected: true, readerLive: true, cloudRoomCount: 2, elapsedMs: 9999 }))
      .toEqual({ kind: "extension" });
  });
  it("reader live with rooms is cloud; signedIn follows anonymity", () => {
    expect(selectRoomSource({ ...base, readerLive: true, cloudRoomCount: 1, user: { isAnonymous: true }, elapsedMs: 9999 }))
      .toEqual({ kind: "cloud", signedIn: false });
    expect(selectRoomSource({ ...base, readerLive: true, cloudRoomCount: 1, user: { isAnonymous: false }, elapsedMs: 9999 }))
      .toEqual({ kind: "cloud", signedIn: true });
  });
  it("first 4s is connecting", () => {
    expect(selectRoomSource({ ...base, elapsedMs: HELLO_TIMEOUT_MS - 1 }))
      .toEqual({ kind: "none", reason: "connecting" });
  });
  it("anonymous or absent user with no rooms is signed_out; Google user is no_rooms", () => {
    expect(selectRoomSource({ ...base, elapsedMs: 9999, user: { isAnonymous: true } }))
      .toEqual({ kind: "none", reason: "no_extension_signed_out" });
    expect(selectRoomSource({ ...base, elapsedMs: 9999, user: null }))
      .toEqual({ kind: "none", reason: "no_extension_signed_out" });
    expect(selectRoomSource({ ...base, elapsedMs: 9999, user: { isAnonymous: false }, readerLive: true }))
      .toEqual({ kind: "none", reason: "no_extension_no_rooms" });
  });
});

describe("shouldStartReader", () => {
  const base = {
    wireReal: true, hasUser: true, shareMode: false, extensionConnected: false,
    helloArrived: false, linkUnreachable: false, elapsedMs: 0,
  };
  it("starts when unreachable, or after the hello timeout", () => {
    expect(shouldStartReader({ ...base, linkUnreachable: true })).toBe(true);
    expect(shouldStartReader({ ...base, elapsedMs: HELLO_TIMEOUT_MS })).toBe(true);
    expect(shouldStartReader(base)).toBe(false);
  });
  it("never starts without a real build, a user, in share mode, or once the extension wins", () => {
    expect(shouldStartReader({ ...base, wireReal: false, linkUnreachable: true })).toBe(false);
    expect(shouldStartReader({ ...base, hasUser: false, linkUnreachable: true })).toBe(false);
    expect(shouldStartReader({ ...base, shareMode: true, linkUnreachable: true })).toBe(false);
    expect(shouldStartReader({ ...base, helloArrived: true, linkUnreachable: true })).toBe(false);
    expect(shouldStartReader({ ...base, extensionConnected: true, elapsedMs: 99999 })).toBe(false);
  });
});

describe("share ids", () => {
  it("generates 20-char alphanumeric ids from injected randomness", () => {
    let n = 0;
    const id = generateShareId((buf) => { for (let i = 0; i < buf.length; i++) buf[i] = (n++) % 62; return buf; });
    expect(id).toHaveLength(20);
    expect(SHARE_ID_RE.test(id)).toBe(true);
  });
  it("generates valid ids with the platform RNG", () => {
    for (let i = 0; i < 20; i++) expect(SHARE_ID_RE.test(generateShareId())).toBe(true);
  });
  it("parses ?share= and rejects malformed values", () => {
    expect(shareIdFromSearch("?share=a1234567890123456789")).toBe("a1234567890123456789");
    expect(shareIdFromSearch("?share=short")).toBeNull();
    expect(shareIdFromSearch("?share=a123456789012345678!")).toBeNull();
    expect(shareIdFromSearch("")).toBeNull();
    expect(shareIdFromSearch("?other=1")).toBeNull();
  });
  it("persists per room and survives throwing storage", () => {
    const mem = new Map<string, string>();
    const storage = {
      getItem: (k: string) => mem.get(k) ?? null,
      setItem: (k: string, v: string) => { mem.set(k, v); },
      removeItem: (k: string) => { mem.delete(k); },
    };
    saveShareId(storage, "demo", "a1234567890123456789");
    expect(loadShareId(storage, "demo")).toBe("a1234567890123456789");
    saveShareId(storage, "demo", null);
    expect(loadShareId(storage, "demo")).toBeNull();
    const broken = { getItem: () => { throw new Error("x"); }, setItem: () => { throw new Error("x"); }, removeItem: () => { throw new Error("x"); } };
    expect(() => saveShareId(broken, "demo", "a1234567890123456789")).not.toThrow();
    expect(loadShareId(broken, "demo")).toBeNull();
    expect(loadShareId(null, "demo")).toBeNull();
  });
});

describe("single ingestion path (extension + cloud dedupe)", () => {
  it("accepts once across both origins, mirrors only extension events, skips unknown rooms", () => {
    const store = createAgentStore({});
    const known = new Set(["demo"]);
    const accepted: string[] = [];
    const after: string[] = [];
    const ingest = createRoomIngestion({
      ingestChecked: (e) => store.ingestChecked(e),
      isRoomKnown: (r) => known.has(r),
      onAccepted: (_r, _f, _e, origin) => { accepted.push(origin); },
      onAfter: (_r, _f, _e, outcome) => { after.push(outcome); },
    });
    const event = ev("e-0000000000000001", 1);
    expect(ingest("demo", "PREFER_ON_DEVICE", event, "extension")).toBe("accepted");
    expect(ingest("demo", "PREFER_ON_DEVICE", event, "cloud")).toBe("duplicate");
    expect(store.events("demo")).toHaveLength(1);
    expect(accepted).toEqual(["extension"]);
    expect(after).toEqual(["accepted", "duplicate"]);
    expect(ingest("nope", "PREFER_ON_DEVICE", ev("e-0000000000000002", 1), "cloud")).toBe("unknown-room");
    expect(ingest("demo", "PREFER_ON_DEVICE", { bad: true }, "cloud")).toBe("invalid");
  });
});

describe("auth emulator env parsing", () => {
  it("accepts loopback host:port only", () => {
    expect(authEmulatorFromEnv({ VITE_AUTH_EMULATOR: "127.0.0.1:9099" })).toEqual({ host: "127.0.0.1", port: 9099 });
    expect(authEmulatorFromEnv({ VITE_AUTH_EMULATOR: "localhost:9099" })).toEqual({ host: "localhost", port: 9099 });
    expect(authEmulatorFromEnv({ VITE_AUTH_EMULATOR: "evil.example.test:9099" })).toBeUndefined();
    expect(authEmulatorFromEnv({ VITE_AUTH_EMULATOR: "127.0.0.1:0" })).toBeUndefined();
    expect(authEmulatorFromEnv({ VITE_AUTH_EMULATOR: "127.0.0.1:notaport" })).toBeUndefined();
    expect(authEmulatorFromEnv({})).toBeUndefined();
    expect(parseEmulatorTarget(" localhost:8080 ")).toEqual({ host: "localhost", port: 8080 });
  });
});

describe("boot exposes app + user via onAuth without changing HostState", () => {
  it("notifies app, then the signed-in user, then the Google user", async () => {
    resetBootStateForTests();
    const app = { name: "app" };
    const infos: Array<{ app: unknown; uid: string | null; isAnonymous: boolean }> = [];
    const fb: FirebasePorts = {
      initializeApp: () => app,
      setDebugFlag: () => undefined,
      newRecaptchaEnterpriseProvider: () => ({}),
      newDebugCompatibleProvider: () => ({}),
      initializeAppCheck: () => ({}),
      getAuth: () => ({}),
      signInAnonymously: () => Promise.resolve({ uid: "anon-1" }),
      onAuthStateChanged: (_a, cb) => { cb(null); return () => undefined; },
      signInWithGooglePopup: () => Promise.resolve({ uid: "google-1" }),
    };
    const hy: HybridPort = { create: () => undefined, initializeDeviceModel: () => Promise.resolve() };
    const env: HostEnv = {
      mode: "dev", origin: "http://localhost:5173", firebaseConfig: { apiKey: "x" },
      extensionOrigins: [], useLimitedUseTokens: false,
    };
    const states: unknown[] = [];
    const s = await boot(env, fb, hy, (st) => states.push(st), { onAuth: (i) => infos.push({ ...i }) });
    expect(s).toEqual({ kind: "ready", uid: "anon-1", isAnonymous: true, appCheck: "debug", deviceModel: "idle" });
    expect(infos[0]).toEqual({ app, uid: null, isAnonymous: false });
    expect(infos[infos.length - 1]).toEqual({ app, uid: "anon-1", isAnonymous: true });
    await onGoogleSignIn(true);
    expect(infos[infos.length - 1]).toEqual({ app, uid: "google-1", isAnonymous: false });
    expect(vi.fn()).toBeDefined();
  });
});
