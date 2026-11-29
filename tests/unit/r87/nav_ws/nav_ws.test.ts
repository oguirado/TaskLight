// R87 W_NAV: no Narration UI, honest Workspaces source + empty states,
// "Open Agents" link. Fail-first against the pre-R87 product code.
import { afterEach, describe, expect, it, vi } from "vitest";
import { mountWall } from "../../../../src/views";
import type { WallMountHandle, WallMountVM } from "../../../../src/views";
import { renderAgentStrip } from "../../../../src/views/agent_strip";
import { renderSwarmView } from "../../../../src/views/swarm";
import type { RoomSource } from "../../../../src/cloud/types";

const handles: WallMountHandle[] = [];
afterEach(() => {
  for (const h of handles.splice(0)) h.destroy();
  document.body.replaceChildren();
});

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
    ...overrides,
  } as WallMountVM;
}

function mount(overrides: Partial<WallMountVM> = {}): HTMLElement {
  const host = document.createElement("div");
  document.body.append(host);
  handles.push(mountWall(host, vm(overrides), { onView: vi.fn() }));
  return host;
}

const text = (n: Node): string => (n.textContent ?? "").replace(/\s+/g, " ").trim();

describe("R87 W_NAV narration removed", () => {
  it.each(["wall", "agenda", "diary", "archive", "memory", "swarm"] as const)(
    "no Narration toggle or panel in the %s view", (view) => {
      const host = mount({ view });
      expect(host.querySelector(".nav-narration-toggle")).toBeNull();
      expect(host.querySelector(".nav-narration-panel")).toBeNull();
      expect(host.querySelector(".nav-narration")).toBeNull();
      const buttons = [...host.querySelectorAll("button")].map((b) => text(b));
      expect(buttons).not.toContain("Narration");
    },
  );

  it("swarm view renders no narrator slot even when one is passed", () => {
    const slot = document.createElement("p");
    slot.textContent = "narrator content";
    const root = (renderSwarmView as never as (
      d: Document, v: unknown, o: unknown,
    ) => HTMLElement)(
      document,
      { room: "demo", agents: [], progress: null, refresh_at_ms: null },
      { narrator: slot },
    );
    expect(root.querySelector(".swarm-narrator")).toBeNull();
    expect(text(root)).not.toContain("narrator content");
  });
});

describe("R87 W_NAV room source labels", () => {
  const cases: ReadonlyArray<[RoomSource, string]> = [
    [{ kind: "extension" }, "Live from this computer"],
    [{ kind: "cloud", signedIn: true }, "From your cloud rooms"],
    [{ kind: "share", room: "demo" }, "Shared room (read-only)"],
  ];
  it.each(cases)("sidebar shows %j as its source label", (roomSource, label) => {
    const host = mount({ roomSource } as Partial<WallMountVM>);
    const rail = host.querySelector(".rail") ?? host;
    expect(text(rail)).toContain(label);
  });

  it("none shows no source label", () => {
    const host = mount({
      roomSource: { kind: "none", reason: "connecting" },
    } as Partial<WallMountVM>);
    const rail = host.querySelector(".rail") ?? host;
    for (const label of ["Live from this computer", "From your cloud rooms", "Shared room (read-only)"]) {
      expect(text(rail)).not.toContain(label);
    }
  });
});

describe("R87 W_NAV empty workspace states", () => {
  const cases: ReadonlyArray<[RoomSource, string]> = [
    [{ kind: "none", reason: "no_extension_signed_out" },
      "No rooms here yet. Sign in with Google to see your cloud rooms, or connect this computer."],
    [{ kind: "none", reason: "no_extension_no_rooms" },
      "Signed in, no cloud rooms yet. Run a harness with TaskLight connected on your computer to publish one."],
    [{ kind: "none", reason: "connecting" }, "Connecting to your rooms…"],
  ];
  it.each(cases)("empty list explains %j and keeps New workspace", (roomSource, expected) => {
    const host = mount({
      workspaces: [], workspace: "", roomSource,
    } as Partial<WallMountVM>);
    expect(text(host)).toContain(expected);
    const buttons = [...host.querySelectorAll("button")].map((b) => text(b));
    expect(buttons.some((b) => b.includes("New workspace"))).toBe(true);
  });

  it("agent strip empty text reflects the source state", () => {
    const empty = { room: "demo", agents: [], progress: null, refresh_at_ms: null } as never;
    const signedOut = renderAgentStrip(document, empty,
      { kind: "none", reason: "no_extension_signed_out" } as never);
    expect(text(signedOut)).not.toContain("Connect your harness and assign work");
    expect(text(signedOut)).toContain("Sign in");
    const connecting = renderAgentStrip(document, empty,
      { kind: "none", reason: "connecting" } as never);
    expect(text(connecting)).toContain("Connecting to your rooms…");
    const extension = renderAgentStrip(document, empty, { kind: "extension" } as never);
    expect(text(extension)).toContain("Connect your harness and assign work");
  });
});

describe("R87 W_NAV agents link", () => {
  it("the Wall Agents card link is Open Agents with data-nav swarm", () => {
    const root = renderAgentStrip(document,
      { room: "demo", agents: [], progress: null, refresh_at_ms: null } as never);
    const buttons = [...root.querySelectorAll<HTMLButtonElement>("button")];
    const open = buttons.filter((b) => text(b) === "Open Agents");
    expect(open).toHaveLength(1);
    expect(open[0]!.dataset.nav).toBe("swarm");
    expect(buttons.map((b) => text(b))).not.toContain("Show all in Swarm");
  });
});
