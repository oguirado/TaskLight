#!/usr/bin/env node
/**
 * live_room_run.mjs - one room scenario played by two MCP harness connections.
 *
 *   node tools/demo/live_room_run.mjs [--room tasklight-live] [--step-ms 1500] [--linger-s 30] [--dry]
 *
 * Two `python3 -m bridge.room.mcp` processes are spawned. Each one speaks JSON-RPC over
 * stdio (initialize, notifications/initialized, tools/call) like tools/demo/run_demo.mjs,
 * so the room takes writes from two independent clients and three agent names: planner
 * (claude-code) plans, builder (codex) executes, reviewer (gemini) decides.
 *
 * Every agent beats as it works: right after agent_lifecycle and again after each step it
 * sends activity_beat (task_id, run_id and a one-line note) so the Wall shows a live agent
 * instead of "Liveness unknown". --linger-s keeps the room open afterwards, one beat per
 * agent every 10 s, and SIGINT/SIGTERM end that loop cleanly instead of killing the children.
 *
 * The environment is inherited from the caller except every CW_* variable: only CW_HOME
 * is kept, so a parent harness cannot pin the room or the agent of this run.
 */
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const PYTHON = process.env.PYTHON ?? "python3";
const MCP_ARGS = ["-m", "bridge.room.mcp"];
const PROTOCOL_VERSION = "2024-11-05";
const CALL_TIMEOUT_MS = 20_000;
const SWARM = "cloud-rooms";
const PLAN_TEMPLATE = "web-app";
const PLAN_TITLE = "Ship cloud rooms";
const DECISION = "Only rooms marked shareable are copied to the cloud. Private rooms, and every evidence file path, stay on this computer.";
const ARCHITECTURE = "Agents talk to TaskLight through MCP. The local bridge keeps the room log; the Wall paints it live and copies shareable rooms to Firestore so a share link can show them read-only.";
const CONSTRAINTS = "Writes go out in batches of at most 100. A revoked share link stops working at once. Nothing private is sent to the cloud.";
const ROOM_RE = /^[a-z0-9][a-z0-9-]{0,47}$/;
const BEAT_NOTE_MAX = 240;
const LINGER_INTERVAL_MS = 10_000;
const LINGER_NOTES = ["Idle between steps, room still open", "Waiting for the next step", "Holding the room open"];
const USAGE =
  "usage: node tools/demo/live_room_run.mjs [--room <name>] [--step-ms <ms>] [--linger-s <s>] [--dry]";

/** Every tool listed here takes op_id; a fresh id per call keeps the demo replay-safe. */
const MUTATING_TOOLS = new Set([
  "activity_beat",
  "agent_lifecycle",
  "plan_create",
  "plan_phase",
  "task_add",
  "task_update",
  "task_claim",
  "task_release",
  "microtask_set",
  "memory_set",
  "room_send",
  "unit_decide",
]);

/** plan_create payload: only the fields its schema declares, no extras. */
const PLAN_TASKS = [
  {
    key: "rules",
    title: "Write Firestore rules",
    type: "feature",
    phase: "build",
    accept: "Rules let an owner write rooms and deny every other client",
    microtasks: [
      { text: "Draft the Firestore rules", accept: "Rooms, events and shares are covered" },
      { text: "Add a deny-by-default test", accept: "A stray write is rejected" },
    ],
  },
  {
    key: "mirror",
    title: "Mirror room events",
    type: "feature",
    phase: "build",
    accept: "Accepted events reach the cloud in lamport order",
    microtasks: [{ text: "Queue and batch the writes", accept: "Batches stay under the write cap" }],
  },
  {
    key: "review",
    title: "Review and decide",
    type: "feature",
    phase: "verify",
    accept: "A verdict is recorded for the mirror work",
    microtasks: [{ text: "Read the mirror diff", accept: "Findings are written down" }],
  },
];

/** plan_create has not run yet, so the planner's opening beats point at the plan itself. */
// Beats must name a real plan task; the planner points at the first task it created.
const PLAN_BEAT_TARGET = { task_id: "T01" };

class ToolRefusal extends Error {
  constructor(tool, code, detail) {
    super(`${tool} refused (${code})${detail === "" ? "" : `: ${detail}`}`);
    this.name = "ToolRefusal";
    this.tool = tool;
    this.code = code;
  }
}

/**
 * A live MCP client: one child process, one stdio JSON-RPC session.
 * Requests are answered by id; a lost child rejects everything still in flight.
 */
class McpRoomClient {
  constructor({ role, cwd, env }) {
    this.role = role;
    this.cwd = cwd;
    this.env = env;
    this.child = null;
    this.lines = null;
    this.pending = new Map();
    this.nextId = 0;
    this.stopping = false;
    this.serverInfo = null;
  }

  async start() {
    const child = spawn(PYTHON, MCP_ARGS, { cwd: this.cwd, env: this.env, stdio: ["pipe", "pipe", "pipe"] });
    this.child = child;
    this.lines = createInterface({ input: child.stdout });
    this.lines.on("line", (line) => this.receiveLine(line));
    this.lines.on("close", () => this.failAll(new Error(`MCP ${this.role} closed before replying`)));
    child.on("error", (error) => this.failAll(error));
    child.stdin.on("error", (error) => this.failAll(error));
    child.on("exit", (code, signal) => {
      if (this.stopping === false) {
        this.failAll(new Error(`MCP ${this.role} exited (${signal ?? code ?? "no status"})`));
      }
    });

    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => {
      for (const line of String(chunk).split("\n")) {
        if (line.trim() !== "") console.error(`${this.role} stderr: ${line}`);
      }
    });

    const initialized = await this.request(
      "initialize",
      {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: `live-room-run/${this.role}`, version: "1" },
      },
      `${this.role} initialize`,
    );
    this.serverInfo = isRecord(initialized) && isRecord(initialized.serverInfo) ? initialized.serverInfo : null;
    this.send({ method: "notifications/initialized" });
    return this.serverInfo;
  }

  async callTool(tool, args) {
    const reply = await this.request("tools/call", { name: tool, arguments: args }, `${this.role} ${tool}`);
    const content = isRecord(reply) && Array.isArray(reply.content) ? reply.content : [];
    const first = content[0];
    const text = isRecord(first) && typeof first.text === "string" ? first.text : "";
    let payload;
    try {
      payload = JSON.parse(text);
    } catch {
      throw new ToolRefusal(tool, "invalid_json", text.slice(0, 240));
    }
    return readToolAnswer(tool, payload, isRecord(reply) && reply.isError === true);
  }

  request(method, params, label) {
    const id = (this.nextId += 1);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`MCP timeout after ${CALL_TIMEOUT_MS} ms: ${label}`));
      }, CALL_TIMEOUT_MS);
      this.pending.set(id, { resolve, reject, timer, label });
      try {
        this.send({ id, method, params });
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error);
      }
    });
  }

  send(message) {
    const stdin = this.child === null ? null : this.child.stdin;
    if (stdin === null || stdin.destroyed === true || stdin.writable === false) {
      throw new Error(`MCP ${this.role} is not writable`);
    }
    stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  }

  receiveLine(line) {
    let reply;
    try {
      reply = JSON.parse(line);
    } catch {
      this.failAll(new Error(`MCP ${this.role} sent invalid JSON: ${line.slice(0, 200)}`));
      return;
    }
    if (isRecord(reply) === false || typeof reply.id !== "number") return;
    const entry = this.pending.get(reply.id);
    if (entry === undefined) return;
    this.pending.delete(reply.id);
    clearTimeout(entry.timer);
    if (reply.error !== undefined && reply.error !== null) {
      entry.reject(new Error(`MCP ${entry.label} failed: ${summariseJson(reply.error)}`));
      return;
    }
    entry.resolve(reply.result);
  }

  failAll(error) {
    for (const [id, entry] of this.pending) {
      this.pending.delete(id);
      clearTimeout(entry.timer);
      entry.reject(error);
    }
  }

  async stop() {
    this.stopping = true;
    this.failAll(new Error(`MCP ${this.role} stopped`));
    if (this.lines !== null) this.lines.close();
    const child = this.child;
    this.child = null;
    if (child === null || child.exitCode !== null || child.signalCode !== null) return;
    await new Promise((resolve) => {
      const done = () => resolve();
      child.once("exit", done);
      child.stdin.end();
      child.kill("SIGTERM");
      setTimeout(done, 2_000).unref();
    });
  }
}

/**
 * --dry replaces the process: calls are printed with the arguments that would be sent,
 * and a tiny in-memory projection answers plan_get, task_claim and friends so the same
 * scenario code runs to the end without touching a room.
 */
class DryRoomClient {
  get clock() { return this.shared.clock; }
  set clock(v) { this.shared.clock = v; }
  get tasks() { return this.shared.tasks; }
  set tasks(v) { this.shared.tasks = v; }
  get memory() { return this.shared.memory; }
  set memory(v) { this.shared.memory = v; }
  get beats() { return this.shared.beats; }
  set beats(v) { this.shared.beats = v; }
  constructor({ role, shared }) {
    this.role = role;
    this.shared = shared ?? { clock: 0, tasks: [], memory: new Map(), beats: new Map() };
  }

  async start() {
    return { name: "dry-run", version: "0" };
  }

  async callTool(tool, args) {
    this.clock += 1;
    return readToolAnswer(tool, this.preview(tool, args), false);
  }

  preview(tool, args) {
    switch (tool) {
      case "agent_lifecycle":
        return { ok: true, agent: args.agent, state: args.state, lamport: this.clock };
      case "activity_beat":
        return this.beat(args);
      case "plan_create":
        return this.createPlan(args);
      case "plan_get":
        return { ok: true, plan: { rev: this.planRev ?? 1 }, tasks: this.tasks.map(cloneTask) };
      case "plan_phase":
        this.planRev = (this.planRev ?? 1) + 1;
        return { ok: true, phase: args.phase, rev: this.planRev };
      case "task_claim": {
        const task = this.task(args.task_id);
        if (task === undefined) return refuse("unknown_task", `no task ${String(args.task_id)}`);
        task.rev += 1;
        task.state = "active";
        task.assignee = args.agent;
        task.claim_lamport = this.clock;
        return {
          ok: true,
          task: { id: task.id, rev: task.rev, assignee: task.assignee, claim_lamport: task.claim_lamport },
        };
      }
      case "task_update": {
        const task = this.task(args.task_id);
        if (task === undefined) return refuse("unknown_task", `no task ${String(args.task_id)}`);
        task.rev += 1;
        if (typeof args.state === "string") task.state = args.state;
        return { ok: true, task: { id: task.id, rev: task.rev, state: task.state } };
      }
      case "microtask_set": {
        const found = this.microtask(args.id);
        if (found === undefined) return refuse("unknown_microtask", `no microtask ${String(args.id)}`);
        found.micro.state = args.state;
        if (typeof args.outcome === "string") found.micro.outcome = args.outcome;
        return { ok: true, microtask: { id: found.micro.id, state: found.micro.state } };
      }
      case "memory_set": {
        const rev = Number.isSafeInteger(args.base_rev) ? args.base_rev : 0;
        this.memory.set(args.section, rev + 1);
        return { ok: true, section: args.section, rev: rev + 1 };
      }
      case "room_send":
        return {
          ok: true,
          event: {
            id: `e-${this.clock.toString(16).padStart(16, "0")}`,
            lamport: this.clock,
            act: args.act,
            to: args.to,
          },
        };
      case "unit_decide":
        return { ok: true, task_id: args.task_id, verdict: args.verdict, lamport: this.clock };
      default:
        return refuse("unknown_tool", `${tool} has no dry preview`);
    }
  }

  /** A beat lands in the shared projection; one on a task the plan never opened is ignored. */
  beat(args) {
    const taskId = typeof args.task_id === "string" ? args.task_id : "";
    const beat = {
      agent: args.agent,
      task_id: taskId,
      micro_id: typeof args.micro_id === "string" ? args.micro_id : "",
      run_id: typeof args.run_id === "string" ? args.run_id : "",
      note: typeof args.note === "string" ? args.note : "",
      lamport: this.clock,
    };
    this.beats.set(args.agent, beat);
    if (this.task(taskId) === undefined) {
      return { ok: true, lamport: this.clock, beat_ts: this.clock, ignored: true, reason: "unknown_task" };
    }
    return { ok: true, lamport: this.clock, beat_ts: this.clock };
  }

  createPlan(args) {
    const tasks = Array.isArray(args.tasks) ? args.tasks : [];
    this.tasks = tasks.map((task, index) => {
      const id = `T${String(index + 1).padStart(2, "0")}`;
      const microtasks = Array.isArray(task.microtasks) ? task.microtasks : [];
      return {
        id,
        key: typeof task.key === "string" ? task.key : `task-${index + 1}`,
        rev: 1,
        state: "todo",
        microtasks: microtasks.map((micro, order) => ({
          id: `${id}.M${String(order + 1).padStart(2, "0")}`,
          text: typeof micro.text === "string" ? micro.text : "",
          state: "pending",
        })),
      };
    });
    return {
      ok: true,
      created: true,
      plan_id: "plan-dry",
      opened_lamport: this.clock,
      conformance: { ok: true, findings: [] },
      ids: Object.fromEntries(this.tasks.map((task) => [task.key, task.id])),
    };
  }

  task(id) {
    return this.tasks.find((task) => task.id === id);
  }

  microtask(id) {
    for (const task of this.tasks) {
      const micro = task.microtasks.find((item) => item.id === id);
      if (micro !== undefined) return { task, micro };
    }
    return undefined;
  }

  async stop() {
    this.memory.clear();
    this.beats.clear();
  }
}

/** Sleeps a SIGINT/SIGTERM can cut short, so a recording stops between two beats. */
class StopSignal {
  constructor() {
    this.stopped = false;
    this.wakers = new Set();
    this.listeners = [];
    for (const signal of ["SIGINT", "SIGTERM"]) {
      const listener = () => this.trip(signal);
      process.on(signal, listener);
      this.listeners.push([signal, listener]);
    }
  }

  trip(signal) {
    if (this.stopped === true) return;
    this.stopped = true;
    console.log(`${signal} received: closing the room after this beat`);
    for (const wake of this.wakers) wake();
    this.wakers.clear();
  }

  sleep(ms) {
    if (this.stopped === true) return Promise.resolve();
    return new Promise((resolve) => {
      let timer;
      const wake = () => {
        clearTimeout(timer);
        this.wakers.delete(wake);
        resolve();
      };
      timer = setTimeout(wake, ms);
      this.wakers.add(wake);
    });
  }

  close() {
    for (const [signal, listener] of this.listeners) process.off(signal, listener);
    this.listeners = [];
    this.wakers.clear();
  }
}

/** One agent name on one connection; prints exactly one line per call. */
class Agent {
  constructor({ name, harness, client, room, stepMs, clock, dry }) {
    this.name = name;
    this.harness = harness;
    this.client = client;
    this.room = room;
    this.stepMs = stepMs;
    this.clock = clock;
    this.dry = dry;
    this.calls = 0;
    this.beats = 0;
    this.runId = "";
    this.aim = null;
  }

  /** agent_lifecycle needs a run_id; a fresh one per run keeps re-runs distinct. */
  async deploy() {
    this.runId = runId(this.name);
    return this.call("agent_lifecycle", {
      state: "deployed",
      run_id: this.runId,
      harness: this.harness,
      swarm: SWARM,
    });
  }

  /**
   * The Wall reads liveness from activity beats: one after the lifecycle call and one
   * after every step, aimed at the work the agent holds at that moment.
   */
  async beat(note, target = this.aim) {
    if (this.runId === "") throw new Error(`${this.name} cannot beat before agent_lifecycle`);
    if (isRecord(target) === false || typeof target.task_id !== "string") {
      throw new Error(`${this.name} cannot beat before it has a task to point at`);
    }
    this.aim = target;
    const fields = { task_id: target.task_id, run_id: this.runId, note: clipNote(note) };
    if (typeof target.micro_id === "string" && target.micro_id !== "") fields.micro_id = target.micro_id;
    this.beats += 1;
    try {
      return await this.call("activity_beat", fields);
    } catch (error) {
      // A beat is only accepted from the agent holding the claim; an idle planner is not an error.
      if (error instanceof ToolRefusal && (error.code === "claimed_by_other" || error.code === "not_claimed")) {
        console.log(`${this.name.padEnd(8)} activity_beat  skipped (${error.code})`);
        return null;
      }
      throw error;
    }
  }

  async call(tool, fields = {}) {
    const args = { room: this.room, agent: this.name, ...fields };
    if (MUTATING_TOOLS.has(tool) && args.op_id === undefined) args.op_id = opId();
    await this.waitTurn();
    this.calls += 1;
    try {
      const result = await this.client.callTool(tool, args);
      this.print(tool, this.dry ? "dry" : "ok", describeArgs(args));
      return result;
    } catch (error) {
      this.print(tool, "error", messageOf(error));
      throw error;
    }
  }

  /** --step-ms is a pause between calls, so the Wall has time to animate. */
  async waitTurn() {
    if (this.clock.started === false) {
      this.clock.started = true;
      return;
    }
    if (this.stepMs > 0) await sleep(this.stepMs);
  }

  print(tool, status, detail) {
    console.log(`${this.name.padEnd(8)} ${tool.padEnd(14)} ${status.padEnd(5)} ${detail}`);
  }
}

/**
 * --linger-s keeps the room open after the scenario: one beat per agent every 10 s,
 * so a recording shows three live agents instead of the last state before the exit.
 */
async function linger(agents, seconds) {
  const stop = new StopSignal();
  const deadline = Date.now() + seconds * 1000;
  const interval = Math.min(LINGER_INTERVAL_MS, seconds * 1000);
  console.log(`lingering ${seconds}s: one beat per agent every ${(interval / 1000).toFixed(0)}s`);
  let round = 0;
  try {
    while (stop.stopped === false && Date.now() < deadline) {
      round += 1;
      const note = LINGER_NOTES[(round - 1) % LINGER_NOTES.length];
      for (const agent of agents) {
        if (stop.stopped === true) break;
        await agent.beat(note);
      }
      const left = deadline - Date.now();
      if (stop.stopped === true || left <= 0) break;
      await stop.sleep(Math.min(interval, left));
    }
  } finally {
    stop.close();
  }
  console.log(stop.stopped ? `linger stopped after ${round} rounds` : `linger done after ${round} rounds`);
}

async function runScenario(options) {
  const clock = { started: false };
  const connections = createConnections(options);
  const agent = (name, harness, client) =>
    new Agent({ name, harness, client, room: options.room, stepMs: options.stepMs, clock, dry: options.dry });

  try {
    for (const connection of connections) {
      const info = await connection.start();
      console.log(
        options.dry
          ? `${connection.role}: dry run, nothing spawned`
          : `${connection.role}: ${serverName(info)} over stdio`,
      );
    }

    const planner = agent("planner", "claude-code", connections[0]);
    const builder = agent("builder", "codex", connections[1]);
    const reviewer = agent("reviewer", "gemini", connections[0]);
    console.log(
      `room ${options.room}: planner and reviewer on ${connections[0].role}, builder on ${connections[1].role}`,
    );

    // 1. Planner: deploy, open the plan, record the privacy decision.
    await planner.deploy();
    const created = await planner.call("plan_create", {
      template_id: PLAN_TEMPLATE,
      title: PLAN_TITLE,
      brief: {
        goal: PLAN_TITLE,
        users: "TaskLight operators and reviewers",
        stack: "TypeScript, Vite and Firestore",
      },
      strict: false,
      tasks: PLAN_TASKS,
    });
    if (created.created !== true) {
      throw new Error(`plan_create did not create a plan: ${summariseJson(created)}`);
    }

    const projection = await planner.call("plan_get", {});
    const rulesId = taskIdFor(created, "rules", projection, 0);
    const mirrorId = taskIdFor(created, "mirror", projection, 1);
    const reviewId = taskIdFor(created, "review", projection, 2);

    await planner.call("memory_set", { section: "architecture", text: ARCHITECTURE, base_rev: 0 });
    await planner.call("memory_set", { section: "decisions", text: DECISION, base_rev: 0 });
    await planner.call("memory_set", { section: "constraints", text: CONSTRAINTS, base_rev: 0 });

    // The plan moves to the phase the agents are working in, so the Wall highlights it.
    const advancePhase = async (who, phase) => {
      try {
        const current = await who.call("plan_get", {});
        const rev = current?.plan?.rev;
        if (Number.isSafeInteger(rev)) await who.call("plan_phase", { phase, base_rev: rev });
      } catch (error) {
        console.log(`${who.name.padEnd(8)} plan_phase     skipped (${error?.code ?? error?.message ?? "error"})`);
      }
    };
    await advancePhase(planner, "build");

    // 2. Builder: take task 1 to done through its microtasks, then claim task 2 and keep it active.
    await builder.deploy();
    await builder.beat("Deployed, waiting for the rules task", { task_id: rulesId });
    const firstClaim = await builder.call("task_claim", { task_id: rulesId });
    await builder.beat("Drafting Firestore rules", { task_id: rulesId });
    const rulesTask = await readTask(builder, rulesId);
    const rulesOutcomes = ["Rules drafted for rooms, events and shares", "Deny-by-default test passes"];
    for (const [order, microId] of microtaskIds(rulesTask).entries()) {
      await builder.call("microtask_set", {
        id: microId,
        state: "done",
        outcome: rulesOutcomes[order] ?? "Done",
        evidence: [path.join(REPO_ROOT, order === 0 ? "firebase/firestore.rules" : "firebase.json")],
        ...claimFence(firstClaim),
      });
      await builder.beat(`Done: ${microtaskText(rulesTask, order)}`, { task_id: rulesId, micro_id: microId });
    }

    // A task is done once all its microtasks are done; task_update only accepts blocked or cancelled.

    const secondClaim = await builder.call("task_claim", { task_id: mirrorId });
    await builder.beat("Claimed the mirror task", { task_id: mirrorId });
    const mirrorTask = await readTask(builder, mirrorId);
    const mirrorMicro = microtaskIds(mirrorTask)[0];
    if (mirrorMicro !== undefined) {
      await builder.call("microtask_set", { id: mirrorMicro, state: "active", ...claimFence(secondClaim) });
      await builder.beat("Queueing the mirror writes", { task_id: mirrorId, micro_id: mirrorMicro });
    }

    // 3. Reviewer: take task 3, hand the review to builder, record the verdict.
    await advancePhase(planner, "verify");
    await reviewer.deploy();
    await reviewer.beat("Deployed, picking up the review", { task_id: reviewId });
    const reviewClaim = await reviewer.call("task_claim", { task_id: reviewId });
    await reviewer.beat("Reading the mirror diff", { task_id: reviewId });
    const reviewTask = await readTask(reviewer, reviewId);
    const reviewMicro = microtaskIds(reviewTask)[0];
    await reviewer.call("room_send", {
      to: "builder",
      act: "handoff",
      text: "Reviewing the mirror queue now: keep the write batch at 100 and never mirror an ONLY_ON_DEVICE room.",
    });
    await reviewer.beat("Handed the mirror review to the builder", { task_id: reviewId });
    if (reviewMicro !== undefined) {
      await reviewer.call("microtask_set", {
        id: reviewMicro,
        state: "done",
        outcome: "Mirror diff read: batching and privacy rules hold",
        evidence: [path.join(REPO_ROOT, "src/cloud/room_mirror.ts")],
        ...claimFence(reviewClaim),
      });
      await reviewer.beat("Review read; recording the verdict", { task_id: reviewId, micro_id: reviewMicro });
    }
    await reviewer.call("unit_decide", {
      task_id: reviewId,
      verdict: "ADMIT",
      reason: "Queue, batching and rules follow the cloud rooms contract",
    });
    await reviewer.beat("Verdict recorded: ADMIT", { task_id: reviewId });

    if (options.lingerS > 0) {
      await linger([planner, builder, reviewer], options.lingerS);
    }

    return {
      room: options.room,
      dry: options.dry,
      calls: planner.calls + builder.calls + reviewer.calls,
      beats: planner.beats + builder.beats + reviewer.beats,
    };
  } finally {
    await Promise.allSettled(connections.map((connection) => connection.stop()));
  }
}

function createConnections(options) {
  if (options.dry === true) {
    const shared = { clock: 0, tasks: [], memory: new Map(), beats: new Map() };
    return [new DryRoomClient({ role: "harness-1", shared }), new DryRoomClient({ role: "harness-2", shared })];
  }
  const env = harnessEnv();
  return [
    new McpRoomClient({ role: "harness-1", cwd: REPO_ROOT, env }),
    new McpRoomClient({ role: "harness-2", cwd: REPO_ROOT, env }),
  ];
}

/** Caller environment minus CW_* pins, with only CW_HOME kept. */
function harnessEnv() {
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    if (key.startsWith("CW_") && key !== "CW_HOME") continue;
    env[key] = value;
  }
  env.PYTHONPATH = [REPO_ROOT, env.PYTHONPATH].filter((part) => typeof part === "string" && part !== "").join(path.delimiter);
  env.PYTHONDONTWRITEBYTECODE = "1";
  return env;
}

function readToolAnswer(tool, answer, isError) {
  const payload = isRecord(answer) && answer.untrusted !== undefined ? answer.untrusted : answer;
  if (isError === true || (isRecord(payload) && payload.ok === false) || (isRecord(answer) && answer.ok === false)) {
    throw new ToolRefusal(tool, refusalCode(payload, answer), summariseJson(payload));
  }
  if (isRecord(payload) === false) {
    throw new ToolRefusal(tool, "invalid_payload", summariseJson(answer));
  }
  return payload;
}

function refusalCode(payload, answer) {
  for (const value of [payload, answer]) {
    if (isRecord(value) && value.code !== undefined && value.code !== null) return String(value.code);
  }
  return "missing_refusal_code";
}

function refuse(code, message) {
  return { ok: false, code, message };
}

async function readTask(agent, taskId) {
  const projection = await agent.call("plan_get", {});
  const task = tasksOf(projection).find((item) => item.id === taskId);
  if (task === undefined) throw new Error(`plan_get did not return task ${taskId}`);
  return task;
}

function tasksOf(projection) {
  return isRecord(projection) && Array.isArray(projection.tasks) ? projection.tasks.filter(isRecord) : [];
}

function taskIdFor(created, key, projection, index) {
  const ids = isRecord(created) && isRecord(created.ids) ? created.ids : {};
  const declared = ids[key];
  if (typeof declared === "string" && declared !== "") return declared;
  const task = tasksOf(projection)[index];
  if (isRecord(task) && typeof task.id === "string" && task.id !== "") return task.id;
  throw new Error(`plan_create returned no id for task "${key}"`);
}

function microtaskIds(task) {
  if (isRecord(task) === false || Array.isArray(task.microtasks) === false) return [];
  return task.microtasks
    .map((micro) => (isRecord(micro) && typeof micro.id === "string" ? micro.id : ""))
    .filter((id) => id !== "");
}

function microtaskText(task, order) {
  const micro = isRecord(task) && Array.isArray(task.microtasks) ? task.microtasks[order] : undefined;
  return isRecord(micro) && typeof micro.text === "string" && micro.text !== "" ? micro.text : "Microtask";
}

/** activity_beat caps the note at 240 characters; keep it one short human line. */
function clipNote(text) {
  const value = typeof text === "string" ? text : String(text);
  return value.length <= BEAT_NOTE_MAX ? value : `${value.slice(0, BEAT_NOTE_MAX - 3)}...`;
}

/** task_claim answers with the fence microtask_set wants; omit it when the server did not send one. */
function claimFence(answer) {
  const lamport = isRecord(answer) && isRecord(answer.task) ? answer.task.claim_lamport : undefined;
  return Number.isSafeInteger(lamport) && lamport > 0 ? { claim_lamport: lamport } : {};
}

function cloneTask(task) {
  return { ...task, microtasks: task.microtasks.map((micro) => ({ ...micro })) };
}

function describeArgs(args) {
  const fields = {};
  for (const [key, value] of Object.entries(args)) {
    if (key === "room" || key === "agent") continue;
    fields[key] = value;
  }
  const text = JSON.stringify(fields);
  if (typeof text !== "string") return "{}";
  return text.length <= 180 ? text : `${text.slice(0, 177)}...`;
}

function summariseJson(value) {
  let text;
  try {
    text = JSON.stringify(value);
  } catch {
    text = undefined;
  }
  if (typeof text !== "string") return String(value).slice(0, 240);
  return text.length <= 240 ? text : `${text.slice(0, 237)}...`;
}

function serverName(info) {
  const name = isRecord(info) && typeof info.name === "string" && info.name !== "" ? info.name : "bridge.room.mcp";
  const version = isRecord(info) && typeof info.version === "string" && info.version !== "" ? info.version : "";
  return version === "" ? name : `${name} ${version}`;
}

function isRecord(value) {
  return value !== null && typeof value === "object" && Array.isArray(value) === false;
}

function messageOf(error) {
  return error instanceof Error ? error.message : String(error);
}

function opId() {
  return randomUUID();
}

function runId(agent) {
  return `${agent}-${randomUUID()}`;
}

function parseArgs(argv) {
  const options = { room: "tasklight-live", stepMs: 1500, lingerS: 0, dry: false, help: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === undefined) continue;
    if (arg === "--dry") {
      options.dry = true;
      continue;
    }
    if (arg === "--help" || arg === "-h") {
      options.help = true;
      continue;
    }
    const split = arg.indexOf("=");
    const flag = split === -1 ? arg : arg.slice(0, split);
    if (flag !== "--room" && flag !== "--step-ms" && flag !== "--linger-s") {
      throw new Error(`unknown argument "${arg}"\n${USAGE}`);
    }
    let value = split === -1 ? undefined : arg.slice(split + 1);
    if (value === undefined) {
      index += 1;
      value = argv[index];
    }
    if (value === undefined || value === "") throw new Error(`${flag} needs a value\n${USAGE}`);
    if (flag === "--room") {
      if (ROOM_RE.test(value) === false) throw new Error(`--room must match ${ROOM_RE.source}: "${value}"`);
      options.room = value;
      continue;
    }
    if (flag === "--linger-s") {
      const lingerS = Number(value);
      if (Number.isFinite(lingerS) === false || lingerS < 0) {
        throw new Error(`--linger-s needs non-negative seconds: "${value}"`);
      }
      options.lingerS = lingerS;
      continue;
    }
    const stepMs = Number(value);
    if (Number.isFinite(stepMs) === false || stepMs < 0) throw new Error(`--step-ms needs milliseconds: "${value}"`);
    options.stepMs = stepMs;
  }
  return options;
}

async function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(messageOf(error));
    process.exitCode = 2;
    return;
  }
  if (options.help === true) {
    console.log(USAGE);
    return;
  }

  const started = Date.now();
  try {
    const summary = await runScenario(options);
    const seconds = ((Date.now() - started) / 1000).toFixed(1);
    console.log(
      `${summary.dry ? "dry" : "live"} room ${summary.room}: ${summary.calls} calls in ${seconds}s`,
    );
  } catch (error) {
    console.error(`failed: ${messageOf(error)}`);
    process.exitCode = 1;
  }
}

await main();
