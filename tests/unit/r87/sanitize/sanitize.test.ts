import { describe, expect, it } from "vitest";
import type { RoomAct, RoomEvent } from "../../../../src/agents/types";
import { canMirror, fromCloudEventDoc, toCloudEventDoc } from "../../../../src/cloud/sanitize";
import { CLOUD_LIMITS } from "../../../../src/cloud/types";

const ROOM = "r87-sanitize";

type PlanView = { title: string; steps: Array<{ text: string; accept?: string }> };

function baseEvent(): RoomEvent {
  return {
    id: "e-0123456789abcdef",
    lamport: 7,
    ts: 1_700_000_000_000,
    room: ROOM,
    agent: "worker",
    act: "step",
    text: "checked the entry point",
  };
}

function event(patch: Record<string, unknown> = {}): RoomEvent {
  return { ...baseEvent(), ...patch } as unknown as RoomEvent;
}

function record(value: unknown): Record<string, unknown> {
  return value as unknown as Record<string, unknown>;
}

/** Sanitized document for a patched event; a broken fixture fails loudly instead of silently. */
function cloud(patch: Record<string, unknown> = {}): Record<string, unknown> {
  const sanitized = toCloudEventDoc(event(patch));
  if (sanitized === null) throw new Error(`fixture was rejected (${Object.keys(patch).join(",")})`);
  return record(sanitized);
}

/** A stored document shaped like the ones Firestore would hand back. */
function stored(patch: Record<string, unknown> = {}): Record<string, unknown> {
  return { ...cloud(), ...patch };
}

function undefinedPaths(value: unknown, path = "$"): string[] {
  if (value === undefined) return [path];
  if (value === null || typeof value !== "object") return [];
  if (Array.isArray(value)) return value.flatMap((item, index) => undefinedPaths(item, `${path}[${index}]`));
  return Object.entries(value as Record<string, unknown>)
    .flatMap(([key, item]) => undefinedPaths(item, `${path}.${key}`));
}

describe("toCloudEventDoc", () => {
  it("copies a plain event field by field", () => {
    expect(toCloudEventDoc(baseEvent())).toEqual({
      id: "e-0123456789abcdef",
      lamport: 7,
      ts: 1_700_000_000_000,
      room: ROOM,
      agent: "worker",
      act: "step",
      text: "checked the entry point",
    });
  });

  it("round-trips through fromCloudEventDoc", () => {
    expect(fromCloudEventDoc(cloud(), ROOM)).toEqual(baseEvent());
  });

  it("keeps every act the contract allows", () => {
    const acts: RoomAct[] = [
      "open", "plan", "step", "question", "answer",
      "handoff", "ack", "heartbeat", "verdict", "close", "op",
    ];
    for (const act of acts) {
      expect(toCloudEventDoc(event({ act }))?.act).toBe(act);
    }
  });

  it("rejects an id outside the id alphabet", () => {
    expect(toCloudEventDoc(event({ id: "bad id!" }))).toBeNull();
  });

  it("rejects an id longer than idChars", () => {
    expect(toCloudEventDoc(event({ id: "x".repeat(CLOUD_LIMITS.idChars + 1) }))).toBeNull();
    expect(toCloudEventDoc(event({ id: "" }))).toBeNull();
  });

  it("rejects a room outside the room pattern", () => {
    expect(toCloudEventDoc(event({ room: "Room One" }))).toBeNull();
    expect(toCloudEventDoc(event({ room: "-leading-dash" }))).toBeNull();
  });

  it("rejects a negative lamport", () => {
    expect(toCloudEventDoc(event({ lamport: -1 }))).toBeNull();
  });

  it("rejects a fractional lamport", () => {
    expect(toCloudEventDoc(event({ lamport: 1.5 }))).toBeNull();
  });

  it("rejects a lamport that is not a number", () => {
    expect(toCloudEventDoc(event({ lamport: "7" }))).toBeNull();
    expect(toCloudEventDoc(event({ lamport: null }))).toBeNull();
  });

  it("rejects a non-finite ts", () => {
    expect(toCloudEventDoc(event({ ts: Number.POSITIVE_INFINITY }))).toBeNull();
    expect(toCloudEventDoc(event({ ts: Number.NaN }))).toBeNull();
  });

  it("rejects a ts that is not a number", () => {
    expect(toCloudEventDoc(event({ ts: "1700000000000" }))).toBeNull();
  });

  it("rejects an empty agent", () => {
    expect(toCloudEventDoc(event({ agent: "" }))).toBeNull();
  });

  it("rejects an act outside RoomAct", () => {
    expect(toCloudEventDoc(event({ act: "shrug" }))).toBeNull();
  });

  it("accepts a zero lamport", () => {
    expect(cloud({ lamport: 0 })["lamport"]).toBe(0);
  });

  it("truncates text to textChars", () => {
    const text = "t".repeat(CLOUD_LIMITS.textChars + 120);
    const sanitized = cloud({ text });
    expect(sanitized["text"]).toHaveLength(CLOUD_LIMITS.textChars);
    expect(sanitized["text"]).toBe(text.slice(0, CLOUD_LIMITS.textChars));
  });

  it("truncates agent to agentChars", () => {
    const agent = "a".repeat(CLOUD_LIMITS.agentChars + 40);
    expect(cloud({ agent })["agent"]).toHaveLength(CLOUD_LIMITS.agentChars);
  });

  it("keeps re and to when they are id-like", () => {
    const sanitized = cloud({ re: "e-ffffffffffffffff", to: "reviewer_2" });
    expect(sanitized["re"]).toBe("e-ffffffffffffffff");
    expect(sanitized["to"]).toBe("reviewer_2");
  });

  it("drops re and to when they are not id-like", () => {
    const sanitized = cloud({ re: "not an id", to: "y".repeat(CLOUD_LIMITS.idChars + 1) });
    expect(sanitized).not.toHaveProperty("re");
    expect(sanitized).not.toHaveProperty("to");
  });

  it("replaces evidence with a count and drops the paths", () => {
    const paths = ["notes/secret-plan.md", "src/cloud/sanitize.ts"];
    const evidence = paths.map((path, index) => ({ path, sha256: String(index).repeat(64) }));
    const sanitized = cloud({ evidence });
    expect(sanitized["evidence_count"]).toBe(2);
    expect(sanitized).not.toHaveProperty("evidence");
  });

  it("omits evidence_count when there is no evidence", () => {
    expect(cloud()).not.toHaveProperty("evidence_count");
    expect(cloud({ evidence: [] })).not.toHaveProperty("evidence_count");
  });

  it("never puts an evidence path in the stored JSON", () => {
    const paths = ["notes/secret-plan.md", "src/agents/types.ts"];
    const evidence = paths.map((path) => ({ path, sha256: "a".repeat(64) }));
    const json = JSON.stringify(cloud({ evidence }));
    for (const path of paths) expect(json).not.toContain(path);
    expect(json).not.toContain("sha256");
  });

  it("caps plan steps at planSteps", () => {
    const steps = Array.from({ length: CLOUD_LIMITS.planSteps + 6 }, (_, index) => ({ text: `step ${index}` }));
    const plan = cloud({ plan: { title: "Verify the wall", steps } })["plan"] as PlanView;
    expect(plan.title).toBe("Verify the wall");
    expect(plan.steps).toHaveLength(CLOUD_LIMITS.planSteps);
    expect(plan.steps[CLOUD_LIMITS.planSteps - 1]?.text).toBe(`step ${CLOUD_LIMITS.planSteps - 1}`);
  });

  it("truncates plan step text and accept", () => {
    const long = "s".repeat(CLOUD_LIMITS.stepTextChars + 90);
    const plan = cloud({ plan: { title: "Verify", steps: [{ text: long, accept: long }] } })["plan"] as PlanView;
    expect(plan.steps[0]?.text).toHaveLength(CLOUD_LIMITS.stepTextChars);
    expect(plan.steps[0]?.accept).toHaveLength(CLOUD_LIMITS.stepTextChars);
  });

  it("drops a plan without a step list", () => {
    expect(cloud({ plan: { title: "No steps" } })).not.toHaveProperty("plan");
    expect(cloud({ plan: { title: "Numeric steps", steps: 3 } })).not.toHaveProperty("plan");
    expect(cloud({ plan: "not a plan" })).not.toHaveProperty("plan");
  });

  it("keeps a step with a valid index and state", () => {
    const step = { index: 2, state: "active", outcome: "entry point renders", took: "3s" };
    expect(cloud({ step })["step"]).toEqual(step);
  });

  it("drops a step with a bad index or state", () => {
    expect(cloud({ step: { index: -1, state: "active" } })).not.toHaveProperty("step");
    expect(cloud({ step: { index: 1.5, state: "active" } })).not.toHaveProperty("step");
    expect(cloud({ step: { state: "done" } })).not.toHaveProperty("step");
    expect(cloud({ step: { index: 0, state: "paused" } })).not.toHaveProperty("step");
  });

  it("drops an op above the size cap", () => {
    const op = { kind: "task.add", blob: "y".repeat(CLOUD_LIMITS.opBytes) };
    expect(JSON.stringify(op).length).toBeGreaterThan(CLOUD_LIMITS.opBytes);
    expect(cloud({ op })).not.toHaveProperty("op");
  });

  it("keeps an op at exactly the size cap", () => {
    const skeleton = JSON.stringify({ kind: "plan.phase", pad: "" });
    const pad = "z".repeat(CLOUD_LIMITS.opBytes - skeleton.length);
    const exact = { kind: "plan.phase", pad };
    expect(JSON.stringify(exact)).toHaveLength(CLOUD_LIMITS.opBytes);
    expect(cloud({ op: exact })["op"]).toEqual(exact);
    expect(cloud({ op: { kind: "plan.phase", pad: `${pad}zz` } })).not.toHaveProperty("op");
  });

  it("drops an op that cannot be serialised", () => {
    const circular: Record<string, unknown> = { kind: "task.add" };
    circular["self"] = circular;
    expect(cloud({ op: circular })).not.toHaveProperty("op");
  });

  it("never emits undefined values", () => {
    const sanitized = cloud({
      plan: { title: "Verify", steps: [{ text: "open the page" }] },
      step: { index: 0, state: "pending" },
    });
    expect(undefinedPaths(sanitized)).toEqual([]);
    expect(Object.values(sanitized).every((value) => value !== undefined)).toBe(true);
  });
});

describe("fromCloudEventDoc", () => {
  it("rejects a document for another room", () => {
    expect(fromCloudEventDoc(stored({ room: "r87-other" }), ROOM)).toBeNull();
  });

  it("rejects a document whose room breaks the pattern", () => {
    expect(fromCloudEventDoc(stored({ room: "R87-Other" }), "R87-Other")).toBeNull();
  });

  it("rejects documents whose fields fail the same checks", () => {
    const broken: Record<string, unknown>[] = [
      { id: "" },
      { id: "bad id" },
      { id: "x".repeat(CLOUD_LIMITS.idChars + 1) },
      { lamport: -1 },
      { lamport: 0.5 },
      { lamport: "7" },
      { ts: Number.NaN },
      { ts: Number.POSITIVE_INFINITY },
      { agent: "" },
      { act: "shrug" },
    ];
    for (const patch of broken) expect(fromCloudEventDoc(stored(patch), ROOM)).toBeNull();
  });

  it("rejects an empty document", () => {
    expect(fromCloudEventDoc({}, ROOM)).toBeNull();
  });

  it("ignores unknown fields", () => {
    const restored = fromCloudEventDoc(stored({ writer: "someone", meta: { origin: "page" } }), ROOM);
    expect(restored).toEqual(baseEvent());
  });

  it("does not restore evidence from evidence_count", () => {
    const restored = fromCloudEventDoc(stored({ evidence_count: 4 }), ROOM);
    expect(restored).toEqual(baseEvent());
    expect(restored).not.toHaveProperty("evidence");
    expect(restored).not.toHaveProperty("evidence_count");
  });

  it("round-trips plan, step and op", () => {
    const plan = {
      title: "Verify the wall",
      steps: [{ text: "open the page", accept: "the page loads" }, { text: "read the strip" }],
    };
    const step = { index: 1, state: "active", outcome: "entry point renders", took: "4s" };
    const op = { kind: "plan.phase", op_id: "op-0001", base_rev: 3 };
    const sanitized = toCloudEventDoc(event({ plan, step, op }));
    expect(sanitized).not.toBeNull();
    expect(fromCloudEventDoc(record(sanitized), ROOM)).toEqual(event({ plan, step, op }));
  });
});

describe("canMirror", () => {
  it("mirrors a room that prefers the device", () => {
    expect(canMirror("PREFER_ON_DEVICE")).toBe(true);
  });

  it("refuses a room that is only on device", () => {
    expect(canMirror("ONLY_ON_DEVICE")).toBe(false);
  });
});

describe("R87 review fixes", () => {
  it("copies op by value and drops nested undefined", async () => {
    const { toCloudEventDoc: to } = await import("../../../../src/cloud/sanitize");
    const op = { kind: "task.add", note: undefined, nested: { a: 1 } } as unknown as RoomEvent["op"];
    const ev = { id: "e-1", lamport: 1, ts: 1, room: "r", agent: "a", act: "op", text: "t", op } as RoomEvent;
    const doc = to(ev);
    expect(doc).not.toBeNull();
    expect(JSON.stringify(doc)).toBe(JSON.stringify(JSON.parse(JSON.stringify(doc))));
    expect(doc?.op !== undefined && "note" in doc.op).toBe(false);
    (op as unknown as { nested: { a: number } }).nested.a = 99;
    expect((doc?.op as unknown as { nested: { a: number } }).nested.a).toBe(1);
  });
  it("clips the plan title", async () => {
    const { toCloudEventDoc: to } = await import("../../../../src/cloud/sanitize");
    const ev = { id: "e-2", lamport: 1, ts: 1, room: "r", agent: "a", act: "plan", text: "t", plan: { title: "x".repeat(5000), steps: [] } } as RoomEvent;
    expect(to(ev)?.plan?.title.length).toBe(CLOUD_LIMITS.stepTextChars);
  });
});

describe("R87 integration review: evidence_count cap", () => {
  it("caps evidence_count at the rules bound", () => {
    const evidence = Array.from({ length: 1001 }, (_, i) => ({ path: `/p/${i}`, sha256: "x" }));
    const ev = { id: "e-3", lamport: 1, ts: 1, room: "r", agent: "a", act: "step", text: "t", evidence } as RoomEvent;
    expect(toCloudEventDoc(ev)?.evidence_count).toBe(1000);
  });
});
