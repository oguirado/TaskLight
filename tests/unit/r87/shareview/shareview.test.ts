// R87 W_SHAREVIEW: share/cloud modes replace the bridge guidance block with
// one calm status line, the share banner is styled, and share mode hides
// controls that change local state. Fail-first against pre-fix code.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mountWall } from "../../../../src/views";
import type { WallMountHandle, WallMountVM, WorkspaceGuidanceVM } from "../../../../src/views";
import { renderShareBanner } from "../../../../src/views/share_panel";
import type { RoomSource } from "../../../../src/cloud/types";

const handles: WallMountHandle[] = [];
afterEach(() => {
  for (const h of handles.splice(0)) h.destroy();
  document.body.replaceChildren();
});

const bridgeGuidance: WorkspaceGuidanceVM = {
  room: "demo",
  heading: "Bridge disconnected",
  action: "Open workspace help",
  connected: false,
  saved: true,
  notices: [],
};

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
    workspaceGuidance: bridgeGuidance,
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
const BRIDGE_COPY = ["Saved progress; connection unavailable", "Bridge disconnected", "Open workspace help"];

describe("R87 W_SHAREVIEW guidance block per room source", () => {
  it("share mode shows one calm line and no bridge copy", () => {
    const host = mount({ roomSource: { kind: "share", room: "demo" } } as Partial<WallMountVM>);
    expect(text(host)).toContain("Shared room · read-only · updates live");
    for (const copy of BRIDGE_COPY) expect(text(host)).not.toContain(copy);
    expect(host.querySelector(".workspace-help")).toBeNull();
  });

  it("cloud mode shows one calm line and no bridge copy", () => {
    const host = mount({ roomSource: { kind: "cloud", signedIn: true } } as Partial<WallMountVM>);
    expect(text(host)).toContain("From your cloud rooms · updates live");
    for (const copy of BRIDGE_COPY) expect(text(host)).not.toContain(copy);
    expect(host.querySelector(".workspace-help")).toBeNull();
  });

  it.each<[string, RoomSource | undefined]>([
    ["extension", { kind: "extension" }],
    ["none", { kind: "none", reason: "connecting" }],
    ["unset", undefined],
  ])("%s source keeps the existing bridge guidance", (_name, roomSource) => {
    const host = mount({ roomSource } as Partial<WallMountVM>);
    expect(text(host)).toContain("Bridge disconnected");
    expect(text(host)).toContain("Saved progress; connection unavailable");
    expect(host.querySelector(".workspace-help")?.textContent).toContain("Open workspace help");
  });
});

describe("R87 W_SHAREVIEW share banner styling hooks", () => {
  it("banner carries the share-banner class and status role", () => {
    const banner = renderShareBanner(document, "demo");
    expect(banner.classList.contains("share-banner")).toBe(true);
    expect(banner.getAttribute("role")).toBe("status");
  });

  it("views.css styles the banner, a full-height rail and the share panel host", () => {
    const css = readFileSync(resolve(__dirname, "../../../../styles/views.css"), "utf8");
    expect(css).toMatch(/\.share-banner\s*\{[^}]*background:/);
    expect(css).toMatch(/\.share-panel-host\s*\{/);
    expect(css).toMatch(/\.rail\s*\{[^}]*position:\s*sticky/);
    expect(css).toMatch(/\.rail\s*\{[^}]*100dvh/);
    expect(css).toMatch(/\.rail\s*\{[^}]*overflow-y:\s*auto/);
  });
});

describe("R87 W_SHAREVIEW share mode hides state-changing controls", () => {
  it("share mode has no New workspace button; extension mode keeps it", () => {
    const share = mount({ roomSource: { kind: "share", room: "demo" } } as Partial<WallMountVM>);
    expect(share.querySelector(".ws-new")).toBeNull();
    const buttons = [...share.querySelectorAll("button")].map((b) => text(b));
    expect(buttons.some((b) => b.includes("New workspace"))).toBe(false);

    const ext = mount({ roomSource: { kind: "extension" } } as Partial<WallMountVM>);
    expect(ext.querySelector(".ws-new")).not.toBeNull();
  });
});
