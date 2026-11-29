// R87 cloud rooms and public shares rules oracle. Needs the Firestore emulator (npm run test:rules).
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, it } from "vitest";
import {
  assertFails,
  assertSucceeds,
  initializeTestEnvironment,
  type RulesTestEnvironment,
} from "@firebase/rules-unit-testing";
import { collection, deleteDoc, doc, getDoc, getDocs, setDoc, updateDoc } from "firebase/firestore";

const RULES = resolve(__dirname, "../../../firebase/firestore.rules");
let env: RulesTestEnvironment;

const SHARE = "ABCDEFGHIJ1234567890"; // 20 chars
const REVOKED_SHARE = "ZZZZZZZZZZZZZZZZZZZZ"; // 20 chars
const ROOM = "workspaces/ws1/rooms/room1";
const EV = "workspaces/ws1/rooms/room1/events/e1";
const SEV = `shares/${SHARE}/events/e1`;

const roomDoc = (over: Record<string, unknown> = {}) => ({
  room: "room1", floor: "PREFER_ON_DEVICE", last_lamport: 1, updated_at: 1000, ...over,
});
const ev = (id: string, over: Record<string, unknown> = {}) => ({
  id, lamport: 1, ts: 1000, room: "room1", agent: "agent-a", act: "open", text: "hi", ...over,
});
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
  await env.withSecurityRulesDisabled(async (ctx) => {
    const db = ctx.firestore();
    await setDoc(doc(db, "workspaces/ws1"), {
      name: "ws1", members: { u_own: "owner", u_ed: "editor", u_view: "viewer" },
    });
    await setDoc(doc(db, ROOM), roomDoc());
    await setDoc(doc(db, EV), ev("e1"));
    await setDoc(doc(db, `shares/${SHARE}`), shareDoc());
    await setDoc(doc(db, SEV), ev("e1"));
    await setDoc(doc(db, `shares/${REVOKED_SHARE}`), shareDoc({ revoked: true }));
    await setDoc(doc(db, `shares/${REVOKED_SHARE}/events/e1`), ev("e1"));
  });
});

const as = (uid: string | null) => (uid ? env.authenticatedContext(uid).firestore() : env.unauthenticatedContext().firestore());
// An anonymous-auth user is signed in with a uid, so an authenticated context models it for rules.
const anon = () => env.authenticatedContext("anon1").firestore();

describe("R87 room docs (workspaces/{w}/rooms/{room})", () => {
  it.each(["u_own", "u_ed", "u_view"])("member %s reads room and lists rooms", async (u) => {
    await assertSucceeds(getDoc(doc(as(u), ROOM)));
    await assertSucceeds(getDocs(collection(as(u), "workspaces/ws1/rooms")));
  });
  it("stranger and unauthenticated cannot read room", async () => {
    await assertFails(getDoc(doc(as("u_out"), ROOM)));
    await assertFails(getDoc(doc(as(null), ROOM)));
    await assertFails(getDocs(collection(as("u_out"), "workspaces/ws1/rooms")));
  });
  it("editor creates a valid room doc", async () => {
    await assertSucceeds(setDoc(doc(as("u_ed"), "workspaces/ws1/rooms/room2"), roomDoc({ room: "room2" })));
  });
  it("owner updates last_lamport", async () => {
    await assertSucceeds(setDoc(doc(as("u_own"), ROOM), roomDoc({ last_lamport: 2, updated_at: 2000 })));
  });
  it("editor updates room doc", async () => {
    await assertSucceeds(setDoc(doc(as("u_ed"), ROOM), roomDoc({ last_lamport: 5 })));
  });
  it("viewer cannot create or update a room doc", async () => {
    await assertFails(setDoc(doc(as("u_view"), "workspaces/ws1/rooms/room2"), roomDoc({ room: "room2" })));
    await assertFails(setDoc(doc(as("u_view"), ROOM), roomDoc({ last_lamport: 2 })));
  });
  it("stranger cannot create a room doc", async () => {
    await assertFails(setDoc(doc(as("u_out"), "workspaces/ws1/rooms/room2"), roomDoc({ room: "room2" })));
  });
  it("private floor ONLY_ON_DEVICE is denied", async () => {
    await assertFails(setDoc(doc(as("u_ed"), "workspaces/ws1/rooms/room2"), roomDoc({ room: "room2", floor: "ONLY_ON_DEVICE" })));
  });
  it("room field mismatching the path is denied", async () => {
    await assertFails(setDoc(doc(as("u_ed"), "workspaces/ws1/rooms/room2"), roomDoc({ room: "room1" })));
  });
  it("unknown key is denied", async () => {
    await assertFails(setDoc(doc(as("u_ed"), "workspaces/ws1/rooms/room2"), roomDoc({ room: "room2", extra: 1 })));
  });
  it("missing required key is denied", async () => {
    const { floor: _drop, ...rest } = roomDoc({ room: "room2" });
    await assertFails(setDoc(doc(as("u_ed"), "workspaces/ws1/rooms/room2"), rest));
  });
  it("negative and non-integer last_lamport are denied", async () => {
    await assertFails(setDoc(doc(as("u_ed"), ROOM), roomDoc({ last_lamport: -1 })));
    await assertFails(setDoc(doc(as("u_ed"), ROOM), roomDoc({ last_lamport: 1.5 })));
  });
  it("updated_at must be a number", async () => {
    await assertFails(setDoc(doc(as("u_ed"), ROOM), roomDoc({ updated_at: "now" })));
  });
  it("delete: editor denied, owner allowed", async () => {
    await assertFails(deleteDoc(doc(as("u_ed"), ROOM)));
    await assertFails(deleteDoc(doc(as("u_view"), ROOM)));
    await assertSucceeds(deleteDoc(doc(as("u_own"), ROOM)));
  });
});

describe("R87 room events (workspaces/{w}/rooms/{room}/events/{eid})", () => {
  it.each(["u_own", "u_ed", "u_view"])("member %s reads event and lists events", async (u) => {
    await assertSucceeds(getDoc(doc(as(u), EV)));
    await assertSucceeds(getDocs(collection(as(u), "workspaces/ws1/rooms/room1/events")));
  });
  it("stranger and unauthenticated cannot read events", async () => {
    await assertFails(getDoc(doc(as("u_out"), EV)));
    await assertFails(getDoc(doc(as(null), EV)));
    await assertFails(getDocs(collection(as("u_out"), "workspaces/ws1/rooms/room1/events")));
  });
  it("editor creates a valid minimal event", async () => {
    await assertSucceeds(setDoc(doc(as("u_ed"), "workspaces/ws1/rooms/room1/events/e2"), ev("e2", { lamport: 2 })));
  });
  it("editor creates an event with every optional field", async () => {
    await assertSucceeds(setDoc(doc(as("u_ed"), "workspaces/ws1/rooms/room1/events/e2"), ev("e2", {
      re: "e1", to: "agent-b", evidence_count: 3,
      plan: { title: "t", steps: [{ text: "s" }] },
      step: { index: 0, state: "done" },
      op: { kind: "task.add" },
    })));
  });
  it.each(["open", "plan", "step", "question", "answer", "handoff", "ack", "heartbeat", "verdict", "close", "op"])(
    "act %s is accepted", async (act) => {
      await assertSucceeds(setDoc(doc(as("u_ed"), `workspaces/ws1/rooms/room1/events/ev-${act}`), ev(`ev-${act}`, { act })));
    });
  it("viewer and stranger cannot create events", async () => {
    await assertFails(setDoc(doc(as("u_view"), "workspaces/ws1/rooms/room1/events/e2"), ev("e2")));
    await assertFails(setDoc(doc(as("u_out"), "workspaces/ws1/rooms/room1/events/e2"), ev("e2")));
    await assertFails(setDoc(doc(as(null), "workspaces/ws1/rooms/room1/events/e2"), ev("e2")));
  });
  it("id field mismatching the document id is denied", async () => {
    await assertFails(setDoc(doc(as("u_ed"), "workspaces/ws1/rooms/room1/events/e2"), ev("eX")));
  });
  it("room field mismatching the path is denied", async () => {
    await assertFails(setDoc(doc(as("u_ed"), "workspaces/ws1/rooms/room1/events/e2"), ev("e2", { room: "room2" })));
  });
  it("text of 4000 chars allowed, 4001 denied", async () => {
    await assertSucceeds(setDoc(doc(as("u_ed"), "workspaces/ws1/rooms/room1/events/e2"), ev("e2", { text: "x".repeat(4000) })));
    await assertFails(setDoc(doc(as("u_ed"), "workspaces/ws1/rooms/room1/events/e3"), ev("e3", { text: "x".repeat(4001) })));
  });
  it("unknown key is denied (raw evidence paths never leave the device)", async () => {
    await assertFails(setDoc(doc(as("u_ed"), "workspaces/ws1/rooms/room1/events/e2"), ev("e2", { evidence: [{ path: "p", sha256: "s" }] })));
    await assertFails(setDoc(doc(as("u_ed"), "workspaces/ws1/rooms/room1/events/e2"), ev("e2", { extra: 1 })));
  });
  it("missing required field is denied", async () => {
    const { text: _drop, ...rest } = ev("e2");
    await assertFails(setDoc(doc(as("u_ed"), "workspaces/ws1/rooms/room1/events/e2"), rest));
  });
  it("unknown act is denied", async () => {
    await assertFails(setDoc(doc(as("u_ed"), "workspaces/ws1/rooms/room1/events/e2"), ev("e2", { act: "banana" })));
  });
  it("agent must be 1..128 chars", async () => {
    await assertFails(setDoc(doc(as("u_ed"), "workspaces/ws1/rooms/room1/events/e2"), ev("e2", { agent: "" })));
    await assertFails(setDoc(doc(as("u_ed"), "workspaces/ws1/rooms/room1/events/e2"), ev("e2", { agent: "a".repeat(129) })));
    await assertSucceeds(setDoc(doc(as("u_ed"), "workspaces/ws1/rooms/room1/events/e2"), ev("e2", { agent: "a".repeat(128) })));
  });
  it("lamport must be an int >= 0 and ts a number", async () => {
    await assertFails(setDoc(doc(as("u_ed"), "workspaces/ws1/rooms/room1/events/e2"), ev("e2", { lamport: -1 })));
    await assertFails(setDoc(doc(as("u_ed"), "workspaces/ws1/rooms/room1/events/e2"), ev("e2", { lamport: 1.5 })));
    await assertFails(setDoc(doc(as("u_ed"), "workspaces/ws1/rooms/room1/events/e2"), ev("e2", { ts: "1000" })));
  });
  it("re/to must be strings of at most 64 chars", async () => {
    await assertFails(setDoc(doc(as("u_ed"), "workspaces/ws1/rooms/room1/events/e2"), ev("e2", { re: "r".repeat(65) })));
    await assertFails(setDoc(doc(as("u_ed"), "workspaces/ws1/rooms/room1/events/e2"), ev("e2", { to: 7 })));
    await assertSucceeds(setDoc(doc(as("u_ed"), "workspaces/ws1/rooms/room1/events/e2"), ev("e2", { re: "r".repeat(64) })));
  });
  it("evidence_count must be an int in 0..1000", async () => {
    await assertFails(setDoc(doc(as("u_ed"), "workspaces/ws1/rooms/room1/events/e2"), ev("e2", { evidence_count: 1001 })));
    await assertFails(setDoc(doc(as("u_ed"), "workspaces/ws1/rooms/room1/events/e2"), ev("e2", { evidence_count: -1 })));
    await assertFails(setDoc(doc(as("u_ed"), "workspaces/ws1/rooms/room1/events/e2"), ev("e2", { evidence_count: 1.5 })));
    await assertSucceeds(setDoc(doc(as("u_ed"), "workspaces/ws1/rooms/room1/events/e2"), ev("e2", { evidence_count: 1000 })));
  });
  it("plan, step and op must be maps", async () => {
    await assertFails(setDoc(doc(as("u_ed"), "workspaces/ws1/rooms/room1/events/e2"), ev("e2", { plan: "nope" })));
    await assertFails(setDoc(doc(as("u_ed"), "workspaces/ws1/rooms/room1/events/e2"), ev("e2", { step: [] })));
    await assertFails(setDoc(doc(as("u_ed"), "workspaces/ws1/rooms/room1/events/e2"), ev("e2", { op: 3 })));
  });
  it("idempotent identical re-write is allowed for an editor", async () => {
    await assertSucceeds(setDoc(doc(as("u_ed"), EV), ev("e1")));
  });
  it("changed re-write of an existing event is denied", async () => {
    await assertFails(setDoc(doc(as("u_ed"), EV), ev("e1", { text: "changed" })));
    await assertFails(updateDoc(doc(as("u_ed"), EV), { text: "changed" }));
  });
  it("viewer identical re-write is still denied (not an editor)", async () => {
    await assertFails(setDoc(doc(as("u_view"), EV), ev("e1")));
  });
  it("delete: editor denied, owner allowed", async () => {
    await assertFails(deleteDoc(doc(as("u_ed"), EV)));
    await assertSucceeds(deleteDoc(doc(as("u_own"), EV)));
  });
});

describe("R87 shares (shares/{s})", () => {
  it("any signed-in user reads a share doc", async () => {
    await assertSucceeds(getDoc(doc(as("u_out"), `shares/${SHARE}`)));
    await assertSucceeds(getDoc(doc(anon(), `shares/${SHARE}`)));
  });
  it("unauthenticated cannot read a share doc", async () => {
    await assertFails(getDoc(doc(as(null), `shares/${SHARE}`)));
  });
  it("owner creates a valid share", async () => {
    await assertSucceeds(setDoc(doc(as("u_new"), "shares/NEWNEWNEWNEWNEWNEW12"), shareDoc({ owner_uid: "u_new" })));
  });
  it("create with another user's owner_uid is denied", async () => {
    await assertFails(setDoc(doc(as("u_new"), "shares/NEWNEWNEWNEWNEWNEW12"), shareDoc()));
  });
  it("create with revoked true is denied", async () => {
    await assertFails(setDoc(doc(as("u_new"), "shares/NEWNEWNEWNEWNEWNEW12"), shareDoc({ owner_uid: "u_new", revoked: true })));
  });
  it("create with a share id that is not 20 chars is denied", async () => {
    await assertFails(setDoc(doc(as("u_new"), "shares/short19chars1234567"), shareDoc({ owner_uid: "u_new" })));
    await assertFails(setDoc(doc(as("u_new"), "shares/thisoneiswaytoolongtobevalid"), shareDoc({ owner_uid: "u_new" })));
  });
  it("create with unknown or missing keys is denied", async () => {
    await assertFails(setDoc(doc(as("u_new"), "shares/NEWNEWNEWNEWNEWNEW12"), shareDoc({ owner_uid: "u_new", extra: 1 })));
    const { room: _drop, ...rest } = shareDoc({ owner_uid: "u_new" });
    await assertFails(setDoc(doc(as("u_new"), "shares/NEWNEWNEWNEWNEWNEW12"), rest));
  });
  it("owner may revoke; only revoked may change", async () => {
    await assertSucceeds(updateDoc(doc(as("u_own"), `shares/${SHARE}`), { revoked: true }));
  });
  it("non-owner cannot revoke", async () => {
    await assertFails(updateDoc(doc(as("u_ed"), `shares/${SHARE}`), { revoked: true }));
    await assertFails(updateDoc(doc(as("u_out"), `shares/${SHARE}`), { revoked: true }));
  });
  it("owner cannot change room, owner_uid or created_at", async () => {
    await assertFails(setDoc(doc(as("u_own"), `shares/${SHARE}`), shareDoc({ room: "room2" })));
    await assertFails(setDoc(doc(as("u_own"), `shares/${SHARE}`), shareDoc({ owner_uid: "u_ed" })));
    await assertFails(setDoc(doc(as("u_own"), `shares/${SHARE}`), shareDoc({ created_at: 2000 })));
  });
  it("no delete, even for the owner", async () => {
    await assertFails(deleteDoc(doc(as("u_own"), `shares/${SHARE}`)));
  });
});

describe("R87 share events (shares/{s}/events/{eid})", () => {
  it("signed-in stranger reads a live share event and lists events", async () => {
    await assertSucceeds(getDoc(doc(as("u_out"), SEV)));
    await assertSucceeds(getDocs(collection(as("u_out"), `shares/${SHARE}/events`)));
  });
  it("anonymous-auth user can read a live share", async () => {
    await assertSucceeds(getDoc(doc(anon(), SEV)));
    await assertSucceeds(getDocs(collection(anon(), `shares/${SHARE}/events`)));
  });
  it("unauthenticated cannot read share events", async () => {
    await assertFails(getDoc(doc(as(null), SEV)));
  });
  it("revoked share events are unreadable", async () => {
    await assertFails(getDoc(doc(as("u_out"), `shares/${REVOKED_SHARE}/events/e1`)));
    await assertFails(getDoc(doc(as("u_own"), `shares/${REVOKED_SHARE}/events/e1`)));
    await assertFails(getDocs(collection(as("u_out"), `shares/${REVOKED_SHARE}/events`)));
  });
  it("events under a missing share are unreadable", async () => {
    await env.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), "shares/GHOSTGHOSTGHOSTGHOST/events/e1"), ev("e1"));
    });
    await assertFails(getDoc(doc(as("u_out"), "shares/GHOSTGHOSTGHOSTGHOST/events/e1")));
  });
  it("share owner creates a valid event", async () => {
    await assertSucceeds(setDoc(doc(as("u_own"), `shares/${SHARE}/events/e2`), ev("e2", { lamport: 2 })));
  });
  it("non-owner share writes are denied (editor member and stranger)", async () => {
    await assertFails(setDoc(doc(as("u_ed"), `shares/${SHARE}/events/e2`), ev("e2")));
    await assertFails(setDoc(doc(as("u_out"), `shares/${SHARE}/events/e2`), ev("e2")));
    await assertFails(setDoc(doc(as(null), `shares/${SHARE}/events/e2`), ev("e2")));
  });
  it("event room must equal the share room", async () => {
    await assertFails(setDoc(doc(as("u_own"), `shares/${SHARE}/events/e2`), ev("e2", { room: "room2" })));
  });
  it("same event validation applies (wrong id, oversized text, unknown key, bad act)", async () => {
    await assertFails(setDoc(doc(as("u_own"), `shares/${SHARE}/events/e2`), ev("eX")));
    await assertFails(setDoc(doc(as("u_own"), `shares/${SHARE}/events/e2`), ev("e2", { text: "x".repeat(4001) })));
    await assertFails(setDoc(doc(as("u_own"), `shares/${SHARE}/events/e2`), ev("e2", { extra: 1 })));
    await assertFails(setDoc(doc(as("u_own"), `shares/${SHARE}/events/e2`), ev("e2", { act: "banana" })));
  });
  it("owner identical re-write allowed, changed re-write denied", async () => {
    await assertSucceeds(setDoc(doc(as("u_own"), SEV), ev("e1")));
    await assertFails(setDoc(doc(as("u_own"), SEV), ev("e1", { text: "changed" })));
  });
  it("non-owner identical re-write is denied", async () => {
    await assertFails(setDoc(doc(as("u_ed"), SEV), ev("e1")));
  });
  it("no delete of share events, even for the owner", async () => {
    await assertFails(deleteDoc(doc(as("u_own"), SEV)));
  });
});

describe("R87 first-run workspace bootstrap", () => {
  it("a new user can read their own absent workspace, then create it", async () => {
    const db = env.authenticatedContext("fresh_user").firestore();
    await assertSucceeds(getDoc(doc(db, "workspaces/fresh_user")));
    await assertSucceeds(setDoc(doc(db, "workspaces/fresh_user"), { name: "personal", members: { fresh_user: "owner" } }));
  });
  it("a user cannot read another user's absent workspace", async () => {
    const db = env.authenticatedContext("fresh_user").firestore();
    await assertFails(getDoc(doc(db, "workspaces/someone_else")));
  });
  it("unauthenticated cannot probe a workspace", async () => {
    await assertFails(getDoc(doc(env.unauthenticatedContext().firestore(), "workspaces/fresh_user")));
  });
});

describe("R87 integration review: share enumeration and workspace squatting", () => {
  it("an anonymous user cannot list the shares collection", async () => {
    await assertFails(getDocs(collection(env.authenticatedContext("anon_lister").firestore(), "shares")));
  });
  it("a user cannot create someone else's personal workspace", async () => {
    const db = env.authenticatedContext("squatter").firestore();
    await assertFails(setDoc(doc(db, "workspaces/victim_uid"), { name: "personal", members: { squatter: "owner" } }));
  });
});
