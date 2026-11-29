// R83 FIX_NAV_PROD: Wall is default, one visible tablist, hidden Messages
// toggle, single Workspace line. Fail-first: these assert the new contract.
import { afterEach, describe, expect, it, vi } from "vitest";
import { startAgentWall, type AgentWall } from "../../../../src/app/agent_wall";
import { createAgentStore } from "../../../../src/app/agent_store";
import { mountWall } from "../../../../src/views";
import type { WallMountHandle, WallMountVM, WallViewId } from "../../../../src/views";

const handles: WallMountHandle[] = [];
const walls: AgentWall[] = [];
afterEach(() => {
  for (const h of handles.splice(0)) h.destroy();
  for (const w of walls.splice(0)) w.destroy();
  document.body.replaceChildren();
  vi.useRealTimers();
});

const clock = {
  now: () => Date.now(),
  setTimeout: (fn: () => void) => Number(setTimeout(fn, 0)),
  clearTimeout: (id: number) => clearTimeout(id as never),
  setInterval: (fn: () => void) => Number(setInterval(fn, 0)),
  clearInterval: (id: number) => clearInterval(id as never),
} as never;

function startNoDefault(): { wallHost: HTMLElement } {
  const wallHost = document.createElement("div");
  const chatHost = document.createElement("div");
  document.body.append(wallHost, chatHost);
  const store = createAgentStore({});
  const wall = startAgentWall({
    wallHost, chatHost, clock, userAgent: "r83-user",
    link: { post: async () => ({ ok: false as const, code: "stopped" }) },
    reviewer: { review: async () => undefined },
  } as never);
  walls.push(wall);
  return { wallHost };
}

function vm(overrides: Partial<WallMountVM> = {}): WallMountVM {
  return {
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
    availability: "Demo",
    ...overrides,
  } as WallMountVM;
}

function mountWallVM(overrides: Partial<WallMountVM> = {}) {
  const host = document.createElement("div");
  document.body.append(host);
  let current = vm(overrides);
  const onView = vi.fn((view: WallViewId) => {
    current = { ...current, view };
    handle?.update(current);
  });
  const handle = mountWall(host, current, { onView });
  handles.push(handle);
  return { host, onView, handle, update: (patch: Partial<WallMountVM>) => {
    current = { ...current, ...patch };
    handle.update(current);
  } };
}

const tabs = (root: ParentNode) =>
  [...root.querySelectorAll<HTMLButtonElement>('[role="tablist"] [role="tab"]')];

describe("R83 default view", () => {
  it("opens on Wall when initialView is absent or invalid", () => {
    expect(startNoDefault().wallHost.querySelector(".app")?.getAttribute("data-view"))
      .toBe("wall");
    const wallHost = document.createElement("div");
    const chatHost = document.createElement("div");
    document.body.append(wallHost, chatHost);
    const wall = startAgentWall({
      wallHost, chatHost, clock, userAgent: "r83-user",
      initialView: "bogus" as never,
      link: { post: async () => ({ ok: false as const, code: "stopped" }) },
      reviewer: { review: async () => undefined },
    } as never);
    walls.push(wall);
    expect(wallHost.querySelector(".app")?.getAttribute("data-view")).toBe("wall");
  });

  it("keeps an explicit initialView", () => {
    const wallHost = document.createElement("div");
    const chatHost = document.createElement("div");
    document.body.append(wallHost, chatHost);
    const wall = startAgentWall({
      wallHost, chatHost, clock, userAgent: "r83-user",
      initialView: "memory",
      link: { post: async () => ({ ok: false as const, code: "stopped" }) },
      reviewer: { review: async () => undefined },
    } as never);
    walls.push(wall);
    expect(wallHost.querySelector(".app")?.getAttribute("data-view")).toBe("memory");
  });
});

describe("R83 primary tablist", () => {
  it("shows Wall, Memory, Agents in one visible tablist", () => {
    const { host } = mountWallVM();
    expect(tabs(host).map(b => b.getAttribute("data-nav"))).toEqual(["wall", "memory", "swarm"]);
    expect(tabs(host).map(b => b.querySelector(".nav-label")?.textContent)).toEqual(["Wall", "Memory", "Agents"]);
    expect(host.querySelector(".nav-more-toggle")).toBeNull();
    expect(host.querySelector(".nav-secondary")).toBeNull();
    const agents = host.querySelector<HTMLButtonElement>('button[data-nav="swarm"]')!;
    expect(agents.getAttribute("role")).toBe("tab");
    expect(agents.closest('[role="tablist"]')).not.toBeNull();
    expect(agents.getAttribute("aria-selected")).toBe("false");
    expect(agents.getAttribute("aria-controls")).toBe(
      host.querySelector<HTMLElement>('button[data-nav="wall"]')!.getAttribute("aria-controls")!
        .replace("wall", "swarm"));
    expect(agents.getAttribute("aria-keyshortcuts")).toBe("3");
    expect(tabs(host).map(b => b.getAttribute("aria-keyshortcuts"))).toEqual(["1", "2", "3"]);
    const wallTab = host.querySelector<HTMLButtonElement>('button[data-nav="wall"]')!;
    expect(wallTab.tabIndex).toBe(0);
    expect(host.querySelector<HTMLButtonElement>('button[data-nav="memory"]')!.tabIndex).toBe(-1);
    expect(agents.tabIndex).toBe(-1);
  });

  it("arrow keys cycle all three primary views with one Tab stop", () => {
    const { host, onView } = mountWallVM();
    const wallTab = host.querySelector<HTMLButtonElement>('button[data-nav="wall"]')!;
    wallTab.focus();
    wallTab.dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true, cancelable: true }));
    expect(onView).toHaveBeenLastCalledWith("swarm");
    const memTab = host.querySelector<HTMLButtonElement>('button[data-nav="memory"]')!;
    memTab.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true }));
    expect(onView).toHaveBeenLastCalledWith("swarm");
  });

  it("legacy deep link keeps Wall as the single tab stop", () => {
    const { host } = mountWallVM({ view: "agenda" as WallViewId });
    const tabbable = tabs(host).filter(b => b.tabIndex === 0);
    expect(tabbable).toHaveLength(1);
    expect(tabbable[0]?.getAttribute("data-nav")).toBe("wall");
    expect(host.querySelector(".app")?.getAttribute("data-view")).toBe("agenda");
  });

  it("Models stays reachable and Narration is removed (R87)", () => {
    const { host } = mountWallVM();
    expect(host.querySelector(".nav-narration-toggle")).toBeNull();
    expect(host.querySelector('button[aria-controls="model-sheet"]')).not.toBeNull();
  });
});

describe("R83 legacy Messages toggle", () => {
  it("hides Messages (legacy) from the rail but keeps the code", () => {
    const { host } = mountWallVM();
    const toggle = host.querySelector<HTMLElement>(".messages-toggle");
    expect(toggle, "messages code must be kept").not.toBeNull();
    expect(toggle!.hidden || toggle!.getAttribute("aria-hidden") === "true"
      || (toggle! as HTMLElement).style.display === "none").toBe(true);
  });
});

describe("R83 single Workspace line", () => {
  it("prints Workspace once when heading and registration notices exist", () => {
    const { host } = mountWallVM({
      workspaceGuidance: {
        room: "demo", heading: "Bridge disconnected", action: "Open workspace help",
        connected: false, saved: false,
        notices: [{ heading: "No harness connected", action: "Ask harness" }],
      } as never,
    });
    const labels = [...host.querySelectorAll("p")]
      .map(p => p.textContent?.trim() ?? "")
      .filter(t => t.startsWith("Workspace:"));
    expect(labels).toEqual(["Workspace: demo"]);
  });
});
