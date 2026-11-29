// R90 share create must name a valid room and a well-formed share id. Needs the Firestore emulator (npm run test:rules).
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, it } from "vitest";
import {
  assertFails,
  assertSucceeds,
  initializeTestEnvironment,
  type RulesTestEnvironment,
} from "@firebase/rules-unit-testing";
import { doc, setDoc } from "firebase/firestore";

const RULES = resolve(__dirname, "../../../firebase/firestore.rules");
let env: RulesTestEnvironment;

const SHARE = "ABCDEFGHIJ1234567890"; // 20 chars
const SHARE_2 = "BCDEFGHIJK1234567890"; // 20 chars
const SHARE_19 = "A".repeat(19);
const SHARE_21 = "A".repeat(21);
const SHARE_DASH = "ABCDEFGHIJ-123456789"; // 20 chars, one dash

const shareDoc = (over: Record<string, unknown> = {}) => ({
  owner_uid: "u_own", room: "room1", created_at: 1000, revoked: false, ...over,
});

beforeAll(async () => {
  env = await initializeTestEnvironment({
    projectId: "demo-context-wall",
    firestore: { rules: readFileSync(RULES, "utf8") },
  });
});
afterAll(async () => { await env?.cleanup(); });

beforeEach(async () => {
  await env.clearFirestore();
});

const as = (uid: string | null) => (uid ? env.authenticatedContext(uid).firestore() : env.unauthenticatedContext().firestore());

const createShare = (shareId: string, over: Record<string, unknown> = {}) =>
  setDoc(doc(as("u_own"), `shares/${shareId}`), shareDoc(over));

describe("R90 share create (shares/{s})", () => {
  it("owner creates a share naming a valid room", async () => {
    await assertSucceeds(createShare(SHARE, { room: "room1" }));
    await assertSucceeds(createShare(SHARE_2, { room: "0-a" }));
  });
  it("a 64-char room is allowed", async () => {
    await assertSucceeds(createShare(SHARE, { room: "a".repeat(64) }));
  });
  it("a room with uppercase is denied", async () => {
    await assertFails(createShare(SHARE, { room: "Room1" }));
    await assertFails(createShare(SHARE, { room: "room1A" }));
  });
  it("a room with a slash is denied", async () => {
    await assertFails(createShare(SHARE, { room: "room/1" }));
    await assertFails(createShare(SHARE, { room: "rooms/room1" }));
  });
  it("an empty room is denied", async () => {
    await assertFails(createShare(SHARE, { room: "" }));
  });
  it("a 65-char room is denied", async () => {
    await assertFails(createShare(SHARE, { room: "a".repeat(65) }));
  });
  it("a room given as a number is denied", async () => {
    await assertFails(createShare(SHARE, { room: 42 }));
    await assertFails(createShare(SHARE, { room: 0 }));
  });
  it("a share id of 19 chars is denied", async () => {
    await assertFails(createShare(SHARE_19));
  });
  it("a share id of 21 chars is denied", async () => {
    await assertFails(createShare(SHARE_21));
  });
  it("a share id with a dash is denied", async () => {
    await assertFails(createShare(SHARE_DASH));
  });
});

describe("R90 revoked share takes no new events", () => {
  const ev = (id: string) => ({ id, lamport: 1, ts: 1000, room: "room1", agent: "agent-a", act: "open", text: "hi" });
  it("owner writes an event into a live share", async () => {
    await assertSucceeds(createShare(SHARE));
    await assertSucceeds(setDoc(doc(as("u_own"), `shares/${SHARE}/events/e1`), ev("e1")));
  });
  it("owner cannot write an event into a revoked share", async () => {
    await env.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), `shares/${SHARE}`), shareDoc({ revoked: true }));
    });
    await assertFails(setDoc(doc(as("u_own"), `shares/${SHARE}/events/e2`), ev("e2")));
  });
});
