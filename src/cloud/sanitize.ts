/**
 * Sanitisers between a room event (`RoomEvent`) and the Firestore document shape frozen in
 * ./types.ts.
 *
 * Both directions run through one validation core, so a document read back from Firestore cannot
 * smuggle in a field the write path would have rejected. Nothing here throws: an event that cannot
 * be represented becomes `null`, and a representable one is truncated to CLOUD_LIMITS rather than
 * rejected for length.
 *
 * Privacy: evidence paths never leave the device; only `evidence_count` is written.
 */
import type {
  RoomAct,
  RoomEvent,
  RoomOpBody,
  RoomPlanBody,
  RoomStepBody,
  StepState,
} from "../agents/types";
import type { CloudEventDoc, RoomFloor } from "./types";
import { CLOUD_LIMITS, EVENT_ID_RE, ROOM_RE } from "./types";

/** Loose view of an event or a stored document; the checks below narrow it back to the contract. */
type Fields = Record<string, unknown>;

const ROOM_ACTS: ReadonlySet<string> = new Set<string>([
  "open", "plan", "step", "question", "answer",
  "handoff", "ack", "heartbeat", "verdict", "close", "op",
]);

const STEP_STATES: ReadonlySet<string> = new Set<string>(["done", "active", "blocked", "pending"]);

function asFields(value: unknown): Fields | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Fields)
    : null;
}

/** Truncate without splitting a surrogate pair, so a clipped emoji stays valid UTF-16. */
function clip(value: string, max: number): string {
  if (value.length <= max) return value;
  const last = value.charCodeAt(max - 1);
  return value.slice(0, last >= 0xd800 && last <= 0xdbff ? max - 1 : max);
}

/** Event ids double as `re`/`to` targets: same alphabet, same length budget. */
function isIdLike(value: unknown): value is string {
  return typeof value === "string" && value.length <= CLOUD_LIMITS.idChars && EVENT_ID_RE.test(value);
}

function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isRoomAct(value: unknown): value is RoomAct {
  return typeof value === "string" && ROOM_ACTS.has(value);
}

function isStepState(value: unknown): value is StepState {
  return typeof value === "string" && STEP_STATES.has(value);
}

function planBody(value: unknown): RoomPlanBody | null {
  const plan = asFields(value);
  if (plan === null) return null;
  const title = plan["title"];
  const rawSteps = plan["steps"];
  if (typeof title !== "string" || !Array.isArray(rawSteps)) return null;
  const steps: RoomPlanBody["steps"] = [];
  for (const entry of rawSteps.slice(0, CLOUD_LIMITS.planSteps)) {
    const step = asFields(entry);
    if (step === null) continue;
    const text = step["text"];
    if (typeof text !== "string") continue;
    const accept = step["accept"];
    steps.push(
      typeof accept === "string"
        ? { text: clip(text, CLOUD_LIMITS.stepTextChars), accept: clip(accept, CLOUD_LIMITS.stepTextChars) }
        : { text: clip(text, CLOUD_LIMITS.stepTextChars) },
    );
  }
  return { title: clip(title, CLOUD_LIMITS.stepTextChars), steps };
}

function stepBody(value: unknown): RoomStepBody | null {
  const step = asFields(value);
  if (step === null) return null;
  const index = step["index"];
  const state = step["state"];
  if (!isCount(index) || !isStepState(state)) return null;
  const body: RoomStepBody = { index, state };
  const outcome = step["outcome"];
  if (typeof outcome === "string") body.outcome = clip(outcome, CLOUD_LIMITS.stepTextChars);
  const took = step["took"];
  if (typeof took === "string") body.took = clip(took, CLOUD_LIMITS.stepTextChars);
  return body;
}

/**
 * `op` is opaque to the cloud but a document has a size budget: an op whose JSON form exceeds
 * CLOUD_LIMITS.opBytes, or cannot be serialised at all, is dropped rather than mangled.
 */
function opCopy(value: unknown): Fields | null {
  const body = asFields(value);
  if (body === null) return null;
  try {
    const json = JSON.stringify(body);
    if (typeof json !== "string" || json.length > CLOUD_LIMITS.opBytes) return null;
    // A copy by value: no caller aliasing and no nested undefined (JSON drops it; Firestore rejects it).
    return asFields(JSON.parse(json));
  } catch {
    return null;
  }
}

/** Shared core: the only place a CloudEventDoc is shaped. */
function sanitizeEvent(source: Fields, room: string): CloudEventDoc | null {
  const id = source["id"];
  const roomValue = source["room"];
  const lamport = source["lamport"];
  const ts = source["ts"];
  const agent = source["agent"];
  const act = source["act"];
  const text = source["text"];
  if (!isIdLike(id)) return null;
  if (typeof roomValue !== "string" || !ROOM_RE.test(roomValue) || roomValue !== room) return null;
  if (!isCount(lamport)) return null;
  if (typeof ts !== "number" || !Number.isFinite(ts)) return null;
  if (typeof agent !== "string" || agent.length === 0) return null;
  if (!isRoomAct(act)) return null;
  if (typeof text !== "string") return null;

  const doc: CloudEventDoc = {
    id,
    lamport,
    ts,
    room: roomValue,
    agent: clip(agent, CLOUD_LIMITS.agentChars),
    act,
    text: clip(text, CLOUD_LIMITS.textChars),
  };

  const re = source["re"];
  if (isIdLike(re)) doc.re = re;
  const to = source["to"];
  if (isIdLike(to)) doc.to = to;

  const evidence = source["evidence"];
  // Capped at the rules bound so a sanitized document is always writable.
  if (Array.isArray(evidence) && evidence.length > 0) doc.evidence_count = Math.min(evidence.length, 1000);

  const plan = planBody(source["plan"]);
  if (plan !== null) doc.plan = plan;
  const step = stepBody(source["step"]);
  if (step !== null) doc.step = step;
  const op = opCopy(source["op"]);
  if (op !== null) doc.op = op as unknown as RoomOpBody;

  return doc;
}

/** Copy an accepted room event into a Firestore document, or null when the cloud cannot hold it. */
export function toCloudEventDoc(event: RoomEvent): CloudEventDoc | null {
  const source = asFields(event);
  if (source === null) return null;
  const room = source["room"];
  if (typeof room !== "string") return null;
  return sanitizeEvent(source, room);
}

/**
 * Strictly read one Firestore document back into a room event; unknown fields are dropped and
 * `evidence_count` is never turned back into evidence, because the paths are gone.
 */
export function fromCloudEventDoc(d: Record<string, unknown>, room: string): RoomEvent | null {
  const source = asFields(d);
  if (source === null) return null;
  const cloudDoc = sanitizeEvent(source, room);
  if (cloudDoc === null) return null;
  const event: RoomEvent = {
    id: cloudDoc.id,
    lamport: cloudDoc.lamport,
    ts: cloudDoc.ts,
    room: cloudDoc.room,
    agent: cloudDoc.agent,
    act: cloudDoc.act,
    text: cloudDoc.text,
  };
  if (cloudDoc.re !== undefined) event.re = cloudDoc.re;
  if (cloudDoc.to !== undefined) event.to = cloudDoc.to;
  if (cloudDoc.plan !== undefined) event.plan = cloudDoc.plan;
  if (cloudDoc.step !== undefined) event.step = cloudDoc.step;
  if (cloudDoc.op !== undefined) event.op = cloudDoc.op;
  return event;
}

/** Rooms that may leave the device: the private floor never does. */
export function canMirror(floor: RoomFloor): boolean {
  return floor === "PREFER_ON_DEVICE";
}
