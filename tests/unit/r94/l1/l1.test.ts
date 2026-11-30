import { describe, expect, it } from "vitest";
import { mountWall, verdictLabel } from "../../../../src/views/index";
import type { WallMountVM } from "../../../../src/views/index";

function vm(over: Partial<WallMountVM> = {}): WallMountVM {
  return {
    now: "09:41",
    model: {
      state: "unavailable",
      label: "Gemini Nano: not available on this device — enable the on-device model flags in Chrome. Rules is the active reviewer.",
    },
    network: "online",
    workspaces: [],
    workspace: "",
    view: "wall",
    archiveScope: "workspace",
    tasks: [],
    agenda: [],
    archive: [],
    ...over,
  };
}

const room = { id: "tasklight-live", name: "TaskLight Live", lens: "dev" as const, accent: "iris" as const };

function mount(over: Partial<WallMountVM> = {}) {
  const host = document.createElement("div");
  const wall = mountWall(host, vm(over));
  return { host, wall };
}

describe("L1 first screen and sidebar polish", () => {
  it("welcomes a first-time visitor while no room exists", () => {
    const { host, wall } = mount();
    const card = host.querySelector(".welcome");
    expect(card).not.toBeNull();
    expect(card!.querySelector(".welcome-title")?.textContent)
      .toBe("TaskLight: a live wall for your AI coding agents");
    expect(card!.querySelector(".welcome-lede")?.textContent)
      .toBe("Agents plan, claim and hand off work through MCP; this wall paints it live.");
    const steps = [...card!.querySelectorAll(".welcome-step")];
    expect(steps).toHaveLength(3);
    expect(steps[0]!.textContent).toContain("Sign in to see your cloud rooms");
    expect(steps[1]!.textContent).toContain("install the TaskLight Connector and the bridge");
    expect(steps[2]!.textContent).toContain("Open a share link");
    const link = steps[1]!.querySelector("a")!;
    expect(link.getAttribute("href")).toBe("https://github.com/oguirado/TaskLight#start-here");
    expect(link.getAttribute("target")).toBe("_blank");
    expect(link.getAttribute("rel")).toContain("noopener");
    wall.destroy();
  });

  it("hides the welcome card once a room exists", () => {
    const { host, wall } = mount({ workspaces: [room], workspace: room.id });
    expect(host.querySelector(".welcome")).toBeNull();
    wall.destroy();
  });

  it("keeps the keyboard guidance out of the visible rail", () => {
    const { host, wall } = mount();
    const help = host.querySelector(".keyboard-help")!;
    expect(help).not.toBeNull();
    expect(help.classList.contains("visually-hidden")).toBe(true);
    expect(host.querySelector(".nav-tabs")!.getAttribute("aria-describedby")).toBe(help.id);
    wall.destroy();
  });

  it("styles the connection and the room as one muted status line", () => {
    const { host, wall } = mount({
      workspaces: [room],
      workspace: room.id,
      workspaceGuidance: { room: room.id, heading: null, action: null, connected: true, saved: false, notices: [] },
    });
    const section = host.querySelector(".workspace-guidance")!;
    const lines = [...section.querySelectorAll(".room-source-status")].map((p) => p.textContent);
    expect(lines).toEqual(["Bridge connected", "Workspace: tasklight-live"]);
    wall.destroy();
  });

  it("shows verdict kinds as words", () => {
    expect(verdictLabel("on_track")).toBe("On track");
    expect(verdictLabel("drift")).toBe("Drift");
    expect(verdictLabel("needs_user")).toBe("Review request");
    expect(verdictLabel("unknown_kind")).toBe("");
  });
});

describe("L1 welcome card placement", () => {
  const emptySwarm = { room: "", agents: [], progress: null } as unknown as WallMountVM["swarm"];
  it("is not shown on a share link, which already names its room", () => {
    const { host } = mount({ roomSource: { kind: "share", room: "tasklight-live" } } as Partial<WallMountVM>);
    expect(host.querySelector(".welcome")).toBeNull();
  });
  it("replaces the empty Agents box instead of repeating it", () => {
    const { host } = mount({ swarm: emptySwarm, roomSource: { kind: "none", reason: "no_extension_signed_out" } } as Partial<WallMountVM>);
    expect(host.querySelector(".welcome")).not.toBeNull();
    expect(host.querySelector(".agent-strip")).toBeNull();
  });
});

describe("L1 welcome on share pages", () => {
  it("is not shown while a share link connects or after it was stopped (room not known yet)", () => {
    const { host } = mount({ roomSource: { kind: "share", room: "" } } as Partial<WallMountVM>);
    expect(host.querySelector(".welcome")).toBeNull();
  });
});
