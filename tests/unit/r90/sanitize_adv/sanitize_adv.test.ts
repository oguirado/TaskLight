import { describe, expect, it } from "vitest";
import { canMirror, fromCloudEventDoc, toCloudEventDoc } from "../../../../src/cloud/sanitize";
import { CLOUD_LIMITS } from "../../../../src/cloud/types";

/** The event argument type, taken from the sanitiser itself so no shape is invented here. */
type EventArg = Parameters<typeof toCloudEventDoc>[0];
type Doc = NonNullable<ReturnType<typeof toCloudEventDoc>>;

const ROOM = "demo";
/** U+1F600, two UTF-16 code units, so a cut can land between the halves. */
const EMOJI = "\u{1F600}";

function asEvent(fields: Record<string, unknown>): EventArg {
  return fields as unknown as EventArg;
}

function baseEvent(patch: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "evt-1",
    lamport: 7,
    ts: 1700000000000,
    room: ROOM,
    agent: "worker",
    act: "step",
    text: "hello",
    ...patch,
  };
}

function docOrNull(patch: Record<string, unknown>): Doc | null {
  return toCloudEventDoc(asEvent(baseEvent(patch)));
}

function doc(patch: Record<string, unknown> = {}): Doc {
  const result = docOrNull(patch);
  if (result === null) throw new Error("expected a document, got null");
  return result;
}

function record(value: unknown): Record<string, unknown> {
  return value as unknown as Record<string, unknown>;
}

/** Copy a CloudEventDoc into the loose record shape the reader takes. */
function asPlainDoc(value: Doc): Record<string, unknown> {
  return { ...value } as unknown as Record<string, unknown>;
}

describe("text limit", () => {
  it("leaves text exactly at CLOUD_LIMITS.textChars unchanged and clips one code unit over", () => {
    const exact = "a".repeat(CLOUD_LIMITS.textChars);
    expect(doc({ text: exact }).text).toBe(exact);

    const clipped = doc({ text: exact + "a" }).text;
    expect(clipped.length).toBe(CLOUD_LIMITS.textChars);
    expect(clipped).toBe(exact);
  });

  it("clips far-over text and still writes the event", () => {
    const far = doc({ text: "x".repeat(CLOUD_LIMITS.textChars * 5) });
    expect(far.text.length).toBe(CLOUD_LIMITS.textChars);
    expect(far.text).toBe("x".repeat(CLOUD_LIMITS.textChars));
    expect(far.id).toBe("evt-1");
  });

  it("drops the astral pair that straddles the cut instead of splitting it", () => {
    const clipped = doc({ text: "a".repeat(CLOUD_LIMITS.textChars - 1) + EMOJI }).text;
    expect(clipped.length).toBe(CLOUD_LIMITS.textChars - 1);
    expect(clipped).toBe("a".repeat(CLOUD_LIMITS.textChars - 1));
    expect(/[\uD800-\uDBFF]$/.test(clipped)).toBe(false);
  });

  it("keeps astral pairs that fall before the cut", () => {
    // 200 + 3900 = 4100 units, so the cut lands inside the trailing run of "a".
    const text = EMOJI.repeat(100) + "a".repeat(CLOUD_LIMITS.textChars - 100);
    const clipped = doc({ text }).text;
    expect(clipped.length).toBe(CLOUD_LIMITS.textChars);
    expect(clipped).toBe(EMOJI.repeat(100) + "a".repeat(CLOUD_LIMITS.textChars - 200));
  });
});

describe("agent limit", () => {
  it("keeps an agent of exactly agentChars and clips one over", () => {
    const exact = "g".repeat(CLOUD_LIMITS.agentChars);
    expect(doc({ agent: exact }).agent).toBe(exact);
    expect(doc({ agent: exact + "g" }).agent).toBe(exact);
  });

  it("clips an astral agent name without leaving a lone high surrogate", () => {
    const clipped = doc({ agent: "g".repeat(CLOUD_LIMITS.agentChars - 1) + EMOJI }).agent;
    expect(clipped).toBe("g".repeat(CLOUD_LIMITS.agentChars - 1));
    expect(/[\uD800-\uDBFF]$/.test(clipped)).toBe(false);
  });
});

describe("plan limit", () => {
  it("keeps only the first planSteps steps, in order", () => {
    const steps = Array.from({ length: CLOUD_LIMITS.planSteps + 5 }, (_, i) => ({ text: `s${i}` }));
    const plan = doc({ act: "plan", plan: { title: "big", steps } }).plan;
    expect(plan).toBeDefined();
    expect(plan!.steps.length).toBe(CLOUD_LIMITS.planSteps);
    expect(plan!.steps[0]).toEqual({ text: "s0" });
    expect(plan!.steps[CLOUD_LIMITS.planSteps - 1]).toEqual({ text: `s${CLOUD_LIMITS.planSteps - 1}` });
  });

  it("clips over-long title, step text and accept to stepTextChars", () => {
    const long = "t".repeat(CLOUD_LIMITS.stepTextChars + 100);
    const clipped = "t".repeat(CLOUD_LIMITS.stepTextChars);
    const plan = doc({ act: "plan", plan: { title: long, steps: [{ text: long, accept: long }] } }).plan;
    expect(plan!.title).toBe(clipped);
    expect(plan!.steps[0]).toEqual({ text: clipped, accept: clipped });
  });

  it("drops malformed plan bodies but keeps the event", () => {
    const noTitle = doc({ plan: { steps: [{ text: "a" }] } });
    expect(noTitle.plan).toBeUndefined();
    expect(noTitle.id).toBe("evt-1");

    const badEntries = doc({ plan: { title: "T", steps: [{ accept: "no text" }, { text: "keep" }, "nope"] } });
    expect(badEntries.plan!.steps).toEqual([{ text: "keep" }]);

    expect(doc({ plan: ["not an object"] }).plan).toBeUndefined();
  });
});

describe("op limit", () => {
  /** Serialised size of the `{ blob: "" }` envelope, measured rather than assumed. */
  const overhead = JSON.stringify({ blob: "" }).length;

  it("keeps an op whose JSON form is exactly opBytes and drops one byte over", () => {
    const atLimit = { blob: "x".repeat(CLOUD_LIMITS.opBytes - overhead) };
    expect(JSON.stringify(atLimit).length).toBe(CLOUD_LIMITS.opBytes);
    const kept = doc({ op: atLimit }).op;
    expect(kept).toBeDefined();
    expect(record(kept)["blob"]).toBe(atLimit.blob);

    const over = { blob: "x".repeat(CLOUD_LIMITS.opBytes - overhead + 1) };
    expect(JSON.stringify(over).length).toBe(CLOUD_LIMITS.opBytes + 1);
    const overDoc = doc({ op: over });
    expect(overDoc.op).toBeUndefined();
    expect(overDoc.id).toBe("evt-1");

    expect(doc({ op: { blob: "x".repeat(CLOUD_LIMITS.opBytes) } }).op).toBeUndefined();
  });

  it("does not throw on cyclic or non-JSON op values and drops them", () => {
    const cyclic: Record<string, unknown> = { name: "loop" };
    cyclic["self"] = cyclic;
    const runCyclic = (): Doc | null => docOrNull({ op: cyclic });
    expect(runCyclic).not.toThrow();
    const cyclicDoc = runCyclic();
    expect(cyclicDoc).not.toBeNull();
    expect(cyclicDoc?.op).toBeUndefined();

    const runBig = (): Doc | null => docOrNull({ op: { big: BigInt(10) } });
    expect(runBig).not.toThrow();
    const bigDoc = runBig();
    expect(bigDoc).not.toBeNull();
    expect(bigDoc?.op).toBeUndefined();

    // A function value is dropped by JSON, not fatal: the rest of the op survives.
    expect(record(doc({ op: { keep: 1, fn: () => 2 } }).op)).toEqual({ keep: 1 });
  });

  it("drops op values that are not plain objects", () => {
    expect(doc({ op: ["a", "b"] }).op).toBeUndefined();
    expect(doc({ op: "op-as-string" }).op).toBeUndefined();
    expect(doc({ op: null }).op).toBeUndefined();
  });
});

describe("evidence arrays", () => {
  it("writes no evidence_count for an empty evidence array", () => {
    expect("evidence_count" in doc({ evidence: [] })).toBe(false);
  });

  it("caps evidence_count at 1000 for 1000 and 5000 entries and never stores the paths", () => {
    const thousand = Array.from({ length: 1000 }, (_, i) => `/repo/file-${i}.ts`);
    expect(doc({ evidence: thousand }).evidence_count).toBe(1000);

    const fiveThousand = Array.from({ length: 5000 }, (_, i) => `/repo/file-${i}.ts`);
    const capped = doc({ evidence: fiveThousand });
    expect(capped.evidence_count).toBe(1000);
    expect(JSON.stringify(capped)).not.toContain("/repo/file-");
  });
});

describe("shape validation", () => {
  it("returns null for ids that fail EVENT_ID_RE", () => {
    const badIds = ["", "has space", "dot.id", "slash/id", "emoji\u{1F600}", "a".repeat(CLOUD_LIMITS.idChars + 1)];
    for (const id of badIds) expect(docOrNull({ id })).toBeNull();
    expect(docOrNull({ id: "a".repeat(CLOUD_LIMITS.idChars) })).not.toBeNull();
    expect(docOrNull({ id: "A-z_09" })).not.toBeNull();
  });

  it("returns null for rooms that fail ROOM_RE", () => {
    // ROOM_RE allows 1 + 63 characters at most.
    const badRooms = ["", "Demo", "-demo", "demo_room", "demo room", "demo!", "a".repeat(65)];
    for (const room of badRooms) expect(docOrNull({ room })).toBeNull();
    expect(docOrNull({ room: "demo" })).not.toBeNull();
    expect(docOrNull({ room: "a".repeat(64) })).not.toBeNull();
    expect(docOrNull({ room: "0-a" })).not.toBeNull();
  });

  it("returns null for malformed scalar fields", () => {
    const patches: Record<string, unknown>[] = [
      { id: undefined },
      { room: undefined },
      { lamport: -1 },
      { lamport: 1.5 },
      { lamport: "7" },
      { ts: Number.NaN },
      { ts: Number.POSITIVE_INFINITY },
      { agent: "" },
      { agent: 42 },
      { act: "shout" },
      { text: 5 },
      { text: undefined },
    ];
    for (const patch of patches) expect(docOrNull(patch)).toBeNull();
  });

  it("returns null for values that are not objects", () => {
    expect(toCloudEventDoc(null as unknown as EventArg)).toBeNull();
    expect(toCloudEventDoc([] as unknown as EventArg)).toBeNull();
    expect(toCloudEventDoc("event" as unknown as EventArg)).toBeNull();
  });

  it("writes exactly the contract fields for a minimal valid event", () => {
    expect(doc()).toEqual({
      id: "evt-1",
      lamport: 7,
      ts: 1700000000000,
      room: ROOM,
      agent: "worker",
      act: "step",
      text: "hello",
    });
  });
});

describe("prototype-pollution keys in op", () => {
  it("keeps __proto__ and constructor as own data keys without touching Object.prototype", () => {
    const op: Record<string, unknown> = JSON.parse(
      '{"__proto__":{"polluted":true},"constructor":{"prototype":{"polluted":true}},"safe":1}',
    );
    const result = doc({ op });
    expect(result.op).toBeDefined();
    const stored = record(result.op);
    expect(Object.prototype.hasOwnProperty.call(stored, "__proto__")).toBe(true);
    expect(Object.prototype.hasOwnProperty.call(stored, "constructor")).toBe(true);
    expect(stored["safe"]).toBe(1);
    expect(Object.getPrototypeOf(stored)).toBe(Object.prototype);
    expect(({} as Record<string, unknown>)["polluted"]).toBeUndefined();
  });
});

describe("fromCloudEventDoc", () => {
  it("returns null when the document room and the path room disagree", () => {
    const stored = asPlainDoc(doc());
    expect(fromCloudEventDoc(stored, "other")).toBeNull();
    expect(fromCloudEventDoc(stored, ROOM)).not.toBeNull();
  });

  it("clips on read and drops fields the write path never produces", () => {
    const stored: Record<string, unknown> = {
      ...asPlainDoc(doc({ text: "z".repeat(CLOUD_LIMITS.textChars + 50), evidence: ["/home/u/secret.txt"] })),
      extra_field: "ignored",
      evidence_count: 999,
    };
    const read = record(fromCloudEventDoc(stored, ROOM));
    expect(read["text"]).toBe("z".repeat(CLOUD_LIMITS.textChars));
    expect("extra_field" in read).toBe(false);
    expect("evidence_count" in read).toBe(false);
    expect("evidence" in read).toBe(false);
  });

  it("round trips every allowed field through the document shape", () => {
    const event = {
      id: "evt-rt_1",
      lamport: 42,
      ts: 1700000000123,
      room: ROOM,
      agent: "claude-code",
      act: "step",
      text: "microtask done",
      re: "evt-0",
      to: "claude-code",
      plan: { title: "Plan", steps: [{ text: "a", accept: "a is done" }, { text: "b" }] },
      step: { index: 1, state: "done", outcome: "green", took: "2m" },
      op: { kind: "step.update", patch: { index: 1, state: "done" }, count: 3 },
    };
    const stored = toCloudEventDoc(asEvent(event));
    expect(stored).not.toBeNull();
    expect(fromCloudEventDoc(asPlainDoc(stored as Doc), ROOM)).toEqual(event);
  });
});

describe("canMirror", () => {
  it("mirrors PREFER_ON_DEVICE and never ONLY_ON_DEVICE", () => {
    expect(canMirror("PREFER_ON_DEVICE")).toBe(true);
    expect(canMirror("ONLY_ON_DEVICE")).toBe(false);
  });
});
