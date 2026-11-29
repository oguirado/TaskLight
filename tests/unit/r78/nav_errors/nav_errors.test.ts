import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mountWall, type WallMountHandle, type WallMountVM, type WallViewId } from "../../../../src/views";
import { renderSwarmView, type AgentBoardViewModel } from "../../../../src/views/swarm";

// R78 FIX_NAV_ERRORS: V4 hide legacy nav, V3 human NOT_LISTED, V8 syncing is not an error.
// Uses committed component boundaries only: mountWall (nav/narration) and renderSwarmView (board).
const handles: WallMountHandle[] = [];

beforeEach(() => {
  document.body.replaceChildren();
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-11-29T12:00:00Z"));
});

afterEach(() => {
  for (const h of handles.splice(0)) h.destroy();
  document.body.replaceChildren();
  vi.clearAllTimers();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const AGENT = {
  agent: "agent-a",
  harness: "Fixture harness",
  run_id: "run-a",
  lifecycle: "finished",
  state: "finished",
  parent: null,
  children: [],
  last_seen_lamport: 1,
  last_seen_ts: 100000,
  current: null,
  counts: { tasks_owned: 0, micros_done: 0, micros_total: 0 },
  tasks: [],
  current_task_id: null,
  active_micro_id: null,
  micro_done: null,
  micro_total: null,
  activity: "done",
  last_beat_ts: 100000,
  last_beat_age_ms: 10,
  waiting_on: [],
  unanswered_questions: 0,
} as unknown as AgentBoardViewModel["agents"][number];

function board(sync_error: string | undefined): AgentBoardViewModel {
  return {
    room: "demo",
    agents: [AGENT],
    progress: null,
    refresh_at_ms: null,
    totals: { working: 0, waiting: 0, idle: 0, registered: 0, finished: 1, failed: 0, unknown: 0, total: 1 },
    ...(sync_error === undefined ? {} : { sync_error }),
  } as AgentBoardViewModel;
}

function mountWallVM(overrides: Partial<WallMountVM> = {}) {
  const host = document.createElement("div");
  document.body.append(host);
  let current: WallMountVM = {
    now: "12:00",
    model: { state: "ready", label: "Model ready" },
    network: "online",
    workspaces: [{ id: "demo", name: "Demo", lens: "dev", accent: "sky" }],
    workspace: "demo",
    view: "wall",
    archiveScope: "workspace",
    tasks: [],
    agenda: [],
    archive: [],
    swarm: board(undefined),
    availability: "Demo",
    ...overrides,
  };
  let handle: WallMountHandle | undefined;
  const onView = vi.fn((view: WallViewId) => {
    current = { ...current, view };
    handle?.update(current);
  });
  handle = mountWall(host, current, { onView });
  handles.push(handle);
  const mounted = handle;
  return {
    host,
    onView,
    update(patch: Partial<WallMountVM>) {
      current = { ...current, ...patch };
      mounted.update(current);
    },
  };
}

const navTabs = (root: ParentNode) =>
  [...root.querySelectorAll<HTMLButtonElement>('[role="tablist"] [role="tab"]')];

describe("R78 V4 legacy views hidden from navigation", () => {
  it("V4 nav exposes only Wall and Memory tabs plus Agents", () => {
    const { host } = mountWallVM();
    expect(navTabs(host).map((b) => b.getAttribute("data-nav"))).toEqual(["wall", "memory", "swarm"]);
    expect(navTabs(host).map((b) => b.querySelector(".nav-label")?.textContent)).toEqual(["Wall", "Memory", "Agents"]);
    expect(host.querySelector('button[data-nav="swarm"] .nav-label')?.textContent).toBe("Agents");
    for (const legacy of ["agenda", "diary", "archive"]) {
      expect(host.querySelector(`button[data-nav="${legacy}"]`), `${legacy} must not offer a nav button`).toBeNull();
    }
  });

  it("V4 shortcuts renumber coherently as Wall 1, Memory 2, Agents 3", () => {
    const { host, onView } = mountWallVM();
    expect(host.querySelector('button[data-nav="wall"]')?.getAttribute("aria-keyshortcuts")).toBe("1");
    expect(host.querySelector('button[data-nav="memory"]')?.getAttribute("aria-keyshortcuts")).toBe("2");
    expect(host.querySelector('button[data-nav="swarm"]')?.getAttribute("aria-keyshortcuts")).toBe("3");
    for (const [key, view] of [["1", "wall"], ["2", "memory"], ["3", "swarm"]] as const) {
      onView.mockClear();
      host.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
      expect(onView).toHaveBeenCalledExactlyOnceWith(view);
    }
    for (const key of ["4", "5", "6"]) {
      onView.mockClear();
      host.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
      expect(onView).not.toHaveBeenCalled();
    }
  });

  it("V4 hidden views still render when selected via deep link", () => {
    for (const view of ["agenda", "diary", "archive"] as const) {
      const { host } = mountWallVM({ view });
      expect(host.querySelector(".app")?.getAttribute("data-view"), `deep link ${view}`).toBe(view);
      expect(host.querySelector("h1")?.textContent).toBe(view[0]!.toUpperCase() + view.slice(1));
    }
  });

  it("V4 legacy deep link keeps exactly one tabbable tab on Wall", () => {
    for (const view of ["agenda", "diary", "archive"] as const) {
      const { host } = mountWallVM({ view });
      const tabbable = navTabs(host).filter((b) => b.tabIndex === 0);
      expect(tabbable, `deep link ${view}`).toHaveLength(1);
      expect(tabbable[0]?.getAttribute("data-nav")).toBe("wall");
    }
  });
});

describe("R78 V3 extension missing is human", () => {
  it("V3 board NOT_LISTED names the Connector and offers workspace help", () => {
    const root = renderSwarmView(document, board("NOT_LISTED") as never);
    const error = root.querySelector(".swarm-sync-error");
    expect(error, "extension error stays a real alert").not.toBeNull();
    expect(error?.getAttribute("role")).toBe("alert");
    expect(error?.textContent).toContain("TaskLight Connector extension is not installed or not enabled");
    expect(root.textContent).not.toContain("Can't read this workspace: NOT_LISTED");
    const detail = root.querySelector(".swarm-sync-error-detail");
    expect(detail?.textContent).toContain("NOT_LISTED");
    expect(detail?.textContent).not.toBe(root.querySelector(".swarm-sync-error-message")?.textContent);
    expect(root.querySelector(".swarm-sync-error-message")?.textContent).not.toContain("NOT_LISTED");
    expect(root.querySelector("button.workspace-help, a.ws-help-link"), "help entry point").not.toBeNull();
  });

  it("V3 board RETRIES_EXHAUSTED is a human sentence with the code only in detail", () => {
    const root = renderSwarmView(document, board("RETRIES_EXHAUSTED") as never);
    expect(root.querySelector(".swarm-sync-error")?.getAttribute("role")).toBe("alert");
    expect(root.querySelector(".swarm-sync-error-message")?.textContent).toMatch(/could not be established/i);
    expect(root.querySelector(".swarm-sync-error-detail")?.textContent).toContain("RETRIES_EXHAUSTED");
    expect(root.textContent).not.toContain("Can't read this workspace: RETRIES_EXHAUSTED");
  });

  it("V3 plain human sentences keep their exact wording", () => {
    const root = renderSwarmView(document, board("Room data could not be read.") as never);
    expect(root.querySelector(".swarm-sync-error")?.textContent).toContain("Can't read this workspace: Room data could not be read.");
    expect(root.querySelector(".swarm-sync-error-detail")).toBeNull();
  });

  it("V3 empty reason keeps the previous unknown-reason wording", () => {
    const root = renderSwarmView(document, board("") as never);
    expect((root.querySelector(".swarm-sync-error")?.textContent ?? "").replace(/\s+/g, " ").trim())
      .toBe("Can't read this workspace: reason unknown");
  });

  it("V3 sync error explains the missing Connector instead of the raw code (R87: no Narration)", () => {
    const { host, update } = mountWallVM({ view: "swarm", swarm: board("NOT_LISTED") });
    update({ view: "swarm", swarm: board("NOT_LISTED") });
    expect(host.querySelector(".swarm-sync-error")?.textContent).toContain("TaskLight Connector extension is not installed or not enabled");
    expect(host.querySelector(".swarm-sync-error-message")?.textContent).not.toContain("NOT_LISTED");
    expect(host.querySelector(".nav-narration-toggle")).toBeNull();
    expect(host.querySelector(".nav-narration-panel")).toBeNull();
  });
});

describe("R78 V8 syncing is not an error", () => {
  it("V8 board syncing renders a neutral progress note, never the red error box", () => {
    const root = renderSwarmView(document, board("Syncing workspace") as never);
    expect(root.querySelector(".swarm-sync-error"), "syncing must not use the error box").toBeNull();
    expect(root.textContent).not.toContain("Can't read this workspace:");
    expect(root.querySelector(".swarm-sync-progress")?.textContent).toContain("Syncing workspace");
    expect(root.querySelector(".swarm-sync-progress")?.getAttribute("role")).toBe("status");
    expect(root.querySelector(".swarm-lanes")?.getAttribute("data-stale")).not.toBe("true");
  });

  it("V8 other sync states are progress, not errors", () => {
    const root = renderSwarmView(document, board("Connecting to bridge") as never);
    expect(root.querySelector(".swarm-sync-error")).toBeNull();
    expect(root.textContent).not.toContain("Can't read this workspace:");
    expect(root.querySelector(".swarm-sync-progress")).not.toBeNull();
  });

  it("V8 syncing stays neutral in the wall (R87: no Narration)", () => {
    const { host, update } = mountWallVM({ view: "swarm", swarm: board("Syncing workspace") });
    update({ view: "swarm", swarm: board("Syncing workspace") });
    expect(host.querySelector(".swarm-sync-error")).toBeNull();
    expect(host.querySelector(".swarm-sync-progress")?.textContent).toContain("Syncing workspace");
    expect(host.textContent).not.toContain("Can't read this workspace:");
    expect(host.querySelector(".nav-narration-toggle")).toBeNull();
    expect(host.querySelector(".nav-narration-panel")).toBeNull();
  });
});
