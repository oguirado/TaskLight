// R87 W_PHANTOM: phantom "(no plan yet)" agent cards on the Wall.
// Sequence mirrors tools/demo/live_room_run.mjs on room tasklight-live
// (planner opens a v2 plan, builder/reviewer claim tasks, reviewer sends a
// handoff, a separate agent posts a single open), plus one legacy agent that
// posts its own contract with act "plan".
import { describe, expect, it } from "vitest";
import { createAgentStore, toWallVM } from "../../../../src/app/agent_store";
import type { RoomEvent } from "../../../../src/agents/types";
import { dropPhantomAgentCards } from "../../../../src/app/agent_wall";

const ROOM = "tasklight-live";
const T0 = 1_700_000_000_000;
const NOW = T0 + 60_000;
const NEUTRAL_HASH = "bc21815d772de0d05df4b2e78c58438de8ede7f321daa5ecf8424d1e92f0a945";

const id = (n: number): string => `e-${n.toString(16).padStart(16, "0")}`;
const ev = (lamport: number, agent: string, act: RoomEvent["act"], text: string, extra: Partial<RoomEvent> = {}): RoomEvent =>
  ({ id: id(lamport), lamport, ts: T0 + lamport * 1000, room: ROOM, agent, act, text, ...extra });
const op = (lamport: number, agent: string, body: Record<string, unknown>): RoomEvent =>
  ev(lamport, agent, "op", "", { op: body as NonNullable<RoomEvent["op"]> });

function liveRoomEvents(): RoomEvent[] {
  return [
    op(1, "planner", { kind: "plan.open", title: "Ship cloud rooms", template_id: "neutral", template_hash: NEUTRAL_HASH, brief: { goal: "Ship cloud rooms" }, phase: "start" }),
    op(2, "planner", { kind: "task.add", title: "Write Firestore rules", type: "action", phase: "start", microtasks: [{ text: "Draft the Firestore rules" }] }),
    op(3, "planner", { kind: "task.add", title: "Mirror room events", type: "action", phase: "start", microtasks: [{ text: "Queue and batch the writes" }] }),
    op(4, "planner", { kind: "task.add", title: "Review and decide", type: "action", phase: "start", microtasks: [{ text: "Read the mirror diff" }] }),
    op(5, "builder", { kind: "task.claim", task_id: "T01" }),
    op(6, "reviewer", { kind: "task.claim", task_id: "T03" }),
    ev(7, "reviewer", "handoff", "Reviewing the mirror queue now", { to: "builder" }),
    ev(8, "claude-code", "open", "Joining the room"),
    ev(9, "solo", "plan", "Solo plan", { plan: { title: "Solo work", steps: [{ text: "Do the thing" }] } }),
  ];
}

function wallVmFor(events: RoomEvent[]) {
  const store = createAgentStore();
  for (const event of events) expect(store.ingest(event), `ingest lamport ${event.lamport}`).toBe(true);
  const base = toWallVM(store.states(), new Map(), { nowMs: NOW, model: { state: "ready", label: "Test" }, network: "online" }, store.plans());
  // The Wall applies dropPhantomAgentCards to the store's task list before rendering.
  return { store, vm: { ...base, tasks: dropPhantomAgentCards(base.tasks) } };
}

describe("phantom (no plan yet) cards", () => {
  it("claim holder reviewer gets no legacy card, only its plan task", () => {
    const { vm } = wallVmFor(liveRoomEvents());
    expect(vm.tasks.some((t) => t.id === `agent:${ROOM}:reviewer`)).toBe(false);
    expect(vm.tasks.some((t) => t.title === "reviewer (no plan yet)")).toBe(false);
    const review = vm.tasks.find((t) => t.id === `plan:${ROOM}:T03`);
    expect(review).toBeDefined();
    expect((review as unknown as { assignee?: string }).assignee).toBe("reviewer");
  });

  it("open-only agent claude-code gets no task card", () => {
    const { store, vm } = wallVmFor(liveRoomEvents());
    expect(vm.tasks.some((t) => t.id === `agent:${ROOM}:claude-code`)).toBe(false);
    expect(vm.tasks.some((t) => t.title === "claude-code (no plan yet)")).toBe(false);
    // The agent is still folded for the Agents strip / chat.
    expect(store.states().some((s) => s.agent === "claude-code")).toBe(true);
  });

  it("agent that released its claim still gets no (no plan yet) card", () => {
    const events = [...liveRoomEvents(), op(10, "reviewer", { kind: "task.release", task_id: "T03" })];
    const { vm } = wallVmFor(events);
    expect(vm.tasks.some((t) => t.id === `agent:${ROOM}:reviewer`)).toBe(false);
    expect(vm.tasks.some((t) => t.title === "reviewer (no plan yet)")).toBe(false);
  });

  it("heartbeat-only agent in a planned room gets no task card", () => {
    const events = liveRoomEvents();
    const last = Math.max(...events.map((e) => e.lamport));
    const { vm } = wallVmFor([...events, ev(last + 1, "pinger", "heartbeat", "still here")]);
    expect(vm.tasks.some((t) => t.id === `agent:${ROOM}:pinger`)).toBe(false);
  });

  it("legacy agent with its own contract keeps its card", () => {
    const { vm } = wallVmFor(liveRoomEvents());
    const solo = vm.tasks.find((t) => t.id === `agent:${ROOM}:solo`);
    expect(solo).toBeDefined();
    expect(solo!.title).toBe("Solo work");
    expect(solo!.steps.map((s) => s.label)).toEqual(["Do the thing"]);
  });

  it("no task title is a (no plan yet) fallback", () => {
    const { vm } = wallVmFor(liveRoomEvents());
    expect(vm.tasks.every((t) => !t.title.endsWith("(no plan yet)"))).toBe(true);
    expect(vm.tasks.map((t) => t.id).sort()).toEqual([
      `agent:${ROOM}:solo`, `plan:${ROOM}:T01`, `plan:${ROOM}:T02`, `plan:${ROOM}:T03`,
    ]);
  });
});
