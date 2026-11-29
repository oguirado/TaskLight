import { afterEach, describe, expect, it } from "vitest";
import { FIXTURE, vm } from "./fixture";
import { ALL_VIEWS, attr, cleanup, click, htmlAttrs, mount, mountSpied, nth, q, qa, txt, txts } from "./helpers";
import type { ViewId } from "../../../src/views/types";

afterEach(cleanup);

const tags = (e: Element): string[] => Array.from(e.children).map((c) => c.tagName.toLowerCase());

describe("B1 structure", () => {
  it("host receives exactly one .app element", () => {
    const { host } = mount();
    expect(host.children.length).toBe(1);
    expect(nth(Array.from(host.children), 0).classList.contains("app")).toBe(true);
  });

  it("app = aside.rail + main.main; main = header.topbar + section.focus + div.view (in this order)", () => {
    const { host } = mount();
    const app = q(host, ".app");
    expect(tags(app)).toEqual(["aside", "main"]);
    expect(nth(Array.from(app.children), 0).classList.contains("rail")).toBe(true);
    const main = nth(Array.from(app.children), 1);
    expect(main.classList.contains("main")).toBe(true);
    // A-U152: inactive lazy panels resolve every primary tab's aria-controls.
    expect(tags(main).slice(0, 3)).toEqual(["header", "section", "div"]);
    const inactive = Array.from(main.children).slice(3);
    expect(inactive).toHaveLength(1);
    for (const panel of inactive) {
      expect(panel.getAttribute("role")).toBe("tabpanel");
      expect((panel as HTMLElement).hidden).toBe(true);
    }
    const [top, focus, view] = Array.from(main.children);
    expect(top?.classList.contains("topbar")).toBe(true);
    expect(focus?.classList.contains("focus")).toBe(true);
    expect(view?.classList.contains("view")).toBe(true);
  });

  it.each(ALL_VIEWS)("root attributes on .app for view %s", (view) => {
    const { host } = mount(vm({ view, workspace: "w3", archiveScope: "all" }));
    const app = q(host, ".app");
    expect(attr(app, "data-view")).toBe(view);
    expect(attr(app, "data-workspace")).toBe("w3");
    expect(attr(app, "data-lens")).toBe("study");
    expect(attr(app, "data-archive-scope")).toBe("all");
  });

  it("data-lens follows the workspace lens (dev workspace)", () => {
    const { host } = mount(vm({ workspace: "w2" }));
    expect(attr(q(host, ".app"), "data-lens")).toBe("dev");
    expect(attr(q(host, ".app"), "data-archive-scope")).toBe("workspace");
  });

  it("document.documentElement is never touched (mount, update, interactions, destroy)", () => {
    const before = htmlAttrs();
    const cls = document.documentElement.className;
    const { host, handle, spies } = mountSpied(vm({ view: "wall" }));
    expect(htmlAttrs()).toEqual(before);
    handle.update(vm({ view: "archive", workspace: "w3", archiveScope: "all" }));
    click(q(host, "button.theme-toggle"));
    click(q(host, "button.nav-item"));
    expect(spies.onThemeToggle).toHaveBeenCalledTimes(1);
    expect(htmlAttrs()).toEqual(before);
    handle.destroy();
    expect(htmlAttrs()).toEqual(before);
    expect(document.documentElement.className).toBe(cls);
  });

  it("rail: brand, nav, heading, workspaces list, new-workspace button, status lines, theme toggle", () => {
    const { host } = mount();
    const rail = q(host, "aside.rail");
    expect(txt(q(rail, ".brand .brand-name"))).toBe("TaskLight");
    q(rail, ".brand > .brand-mark");
    q(rail, "nav.nav");
    expect(txt(q(rail, ".rail-heading > span"))).toBe("Workspaces");
    q(rail, ".rail-heading > .rail-heading-meta");
    q(rail, "ul.workspaces");
    q(rail, "button.ws-new > .ws-new-icon");
    expect(txt(q(rail, "button.ws-new"))).toBe("New workspace");
    q(rail, ".rail-status");
    expect(txt(q(rail, "button.theme-toggle"))).not.toBe("");
  });

  it("status lines: data-model and data-network with text", () => {
    const { host } = mount(vm({ model: { state: "downloading", label: "Downloading Gemini Nano 41 %" }, network: "offline" }));
    // A-R40: health is passive beside the single Models popup, U138 M7 / U118 M4.
    const model = q(host, '.model-health[data-model="downloading"]');
    expect(txt(q(model, ".status-text"))).toBe("Downloading Gemini Nano 41 %");
    q(model, ".status-dot");
    const net = q(host, '.status-line[data-network="offline"]');
    expect(txt(q(net, ".status-text"))).toMatch(/offline/i);
  });

  it("network online shows an online text", () => {
    const { host } = mount();
    expect(txt(q(host, '.status-line[data-network="online"] .status-text'))).toMatch(/online/i);
    expect(qa(host, '.status-line[data-network="offline"]').length).toBe(0);
  });

  it("topbar: view-eyebrow = workspace name, h1.view-title = view title, view-sub carries vm.now", () => {
    const titles: Record<ViewId, string> = { wall: "Wall", agenda: "Agenda", diary: "Diary", archive: "Archive", memory: "Memory" }; // A-U62b: ViewId gains "memory"
    for (const view of ALL_VIEWS) {
      const { host, handle } = mount(vm({ view }));
      const top = q(host, "header.topbar");
      expect(txt(q(top, ".topbar-titles > p.view-eyebrow"))).toBe("Backend & API");
      expect(txt(q(top, ".topbar-titles > h1.view-title"))).toBe(titles[view]);
      expect(txt(q(top, ".topbar-titles > p.view-sub"))).toContain(FIXTURE.now);
      handle.destroy();
    }
  });

  it("view-sub counts open (non-archived) tasks of the workspace and names the lens", () => {
    const { host } = mount(vm({ workspace: "w1" }));
    expect(txt(q(host, "p.view-sub"))).toMatch(/2 open/);
    expect(txt(q(host, "p.view-sub"))).toMatch(/Development/);
    const { host: h3 } = mount(vm({ workspace: "w3" }));
    expect(txt(q(h3, "p.view-sub"))).toMatch(/Study/);
  });
});

describe("B3 views and navigation", () => {
  // A-U152: complete primary tabs precede the secondary Swarm destination.
  it("keeps ordered shortcuts, a roving tab stop and resolving panel relationships", () => {
    const { host } = mount();
    const buttons = qa<HTMLButtonElement>(host, ".navigation-panel button[data-nav]");
    // A-V1: Agents is first and the existing shortcuts stay attached to their destinations.
    // R78 V4: Wall 1, Memory 2, Agents 3; Agenda/Diary/Archive leave navigation.
    expect(buttons.map(button => button.dataset.nav)).toEqual(["swarm", "wall", "memory"]);
    expect(buttons.map(button => button.getAttribute("aria-keyshortcuts"))).toEqual(["3", "1", "2"]);
    const tabs = buttons.slice(1);
    expect(tabs.filter(button => button.tabIndex === 0)).toEqual([tabs[0]]);
    expect(host.querySelector("nav.nav")?.getAttribute("role")).toBeNull();
    expect(host.querySelector('[role="tablist"]')?.getAttribute("aria-orientation")).toBe("vertical");
    for (const button of tabs) {
      expect(button.getAttribute("role")).toBe("tab");
      expect(button.getAttribute("aria-selected")).toBe(String(button.dataset.nav === "wall"));
      const panel = document.getElementById(button.getAttribute("aria-controls")!)!;
      expect(host.contains(panel)).toBe(true);
      expect(panel.getAttribute("role")).toBe("tabpanel");
      expect(panel.getAttribute("aria-labelledby")).toBe(button.id);
      expect(panel.hidden).toBe(button.dataset.nav !== "wall");
    }
    expect(buttons[0]!.closest('[role="tablist"]')).toBeNull();
    expect(buttons[0]!.getAttribute("aria-selected")).toBeNull();
    expect(buttons[0]!.tabIndex).toBe(0);
  });

  // A-U152: each compact disclosure controls only its own complete navigation.
  it("gives mounted navigation disclosures unique resolving relationships", () => {
    const first = mount(), second = mount();
    const ids = [first, second].map(({ host }) => {
      const toggle = q<HTMLButtonElement>(host, ".nav-toggle");
      expect(toggle.type).toBe("button");
      expect(toggle.getAttribute("aria-expanded")).toBe("false");
      const id = toggle.getAttribute("aria-controls")!;
      const panel = document.getElementById(id)!;
      expect(host.contains(panel)).toBe(true);
      expect(panel.querySelectorAll("button[data-nav]")).toHaveLength(3);
      return id;
    });
    expect(new Set(ids).size).toBe(2);
  });
  // A-R40: restore five primary tabs and keep Swarm secondary, U138 M1.
  // R78 V4: only Wall and Memory remain as primary tabs (Wall 1, Memory 2).
  it("renders two primary nav buttons with data-nav, aria-keyshortcuts 1-2 and kbd.nav-key", () => {
    const { host } = mount();
    // A-V1: the five Wall destinations are now secondary tabs inside More.
    const items = qa<HTMLButtonElement>(host, '[role="tablist"] button.nav-item');
    expect(items.map((b) => attr(b, "data-nav"))).toEqual(["wall", "memory"]);
    expect(items.map((b) => attr(b, "aria-keyshortcuts"))).toEqual(["1", "2"]);
    expect(items.map((b) => txt(q(b, "kbd.nav-key")))).toEqual(["1", "2"]);
    for (const b of items) {
      expect(b.tagName).toBe("BUTTON");
      expect(attr(b, "type")).toBe("button");
      q(b, ".nav-icon");
      expect(txt(q(b, ".nav-label"))).not.toBe("");
    }
  });

  it.each(ALL_VIEWS)("aria-current=page only on the active view (%s)", (view) => {
    const { host } = mount(vm({ view }));
    // R78 V4: hidden legacy views render via deep link but have no nav button to mark.
    if (view === "agenda" || view === "diary" || view === "archive") {
      expect(qa(host, "button.nav-item[aria-current]")).toHaveLength(0);
      expect(attr(q(host, ".app"), "data-view")).toBe(view);
      return;
    }
    const cur = qa(host, "button.nav-item[aria-current]");
    expect(cur.length).toBe(1);
    expect(attr(nth(cur, 0), "data-nav")).toBe(view);
    expect(attr(nth(cur, 0), "aria-current")).toBe("page");
  });

  it.each([
    ["wall", "section.board"], ["agenda", "section.agenda"], ["diary", "section.diary"], ["archive", "section.archive"],
  ] as const)("view %s renders only %s inside div.view", (view, sel) => {
    const { host } = mount(vm({ view }));
    const v = q(host, "div.view");
    const present = ["section.board", "section.agenda", "section.diary", "section.archive"].filter((s) => v.querySelector(s));
    expect(present).toEqual([sel]);
    expect(Array.from(v.children).length).toBe(1);
  });

  it.each(["wall"] as const)("clicking nav %s calls onView with that id and does not change the view itself", (target) => {
    const { host, spies } = mountSpied(vm({ view: "wall" }));
    click(q(host, `button.nav-item[data-nav="${target}"]`));
    expect(spies.onView).toHaveBeenCalledTimes(1);
    expect(spies.onView).toHaveBeenCalledWith(target);
    expect(attr(q(host, ".app"), "data-view")).toBe("wall");
    expect(attr(q(host, "button.nav-item[aria-current]"), "data-nav")).toBe("wall");
    expect(qa(host, "section.board").length).toBe(1);
  });

  it("works without handlers (click does not throw)", () => {
    const { host } = mount();
    expect(() => click(q(host, 'button.nav-item[data-nav="wall"]'))).not.toThrow();
  });

  it("clicking on the nav icon or label bubbles to a single onView call", () => {
    const { host, spies } = mountSpied();
    click(q(host, 'button.nav-item[data-nav="memory"] .nav-label'));
    expect(spies.onView.mock.calls).toEqual([["memory"]]);
  });

  it("nav labels are the view names", () => {
    const { host } = mount();
    // A-R40: Memory is the last primary tab, U138 M1.
    // R78 V4: only Wall and Memory keep nav labels; legacy views are hidden.
    expect(txts(host, "nav.nav .nav-label")).toEqual(["Wall", "Memory"]);
  });
});

describe("B13 theme", () => {
  it("button.theme-toggle calls onThemeToggle() once, with no argument, and nothing else", () => {
    const { host, spies } = mountSpied();
    const b = q<HTMLButtonElement>(host, "button.theme-toggle");
    expect(attr(b, "type")).toBe("button");
    click(b);
    expect(spies.onThemeToggle).toHaveBeenCalledTimes(1);
    expect(spies.onThemeToggle.mock.calls[0]).toEqual([]);
    expect(spies.onView).not.toHaveBeenCalled();
    expect(spies.onWorkspace).not.toHaveBeenCalled();
    expect(spies.onArchiveScope).not.toHaveBeenCalled();
    expect(spies.onRestore).not.toHaveBeenCalled();
    expect(spies.onNewWorkspace).not.toHaveBeenCalled();
  });

  it("does not set data-theme itself (host owns the theme)", () => {
    const { host } = mountSpied();
    click(q(host, "button.theme-toggle"));
    expect(document.documentElement.hasAttribute("data-theme")).toBe(false);
    expect(q(host, ".app").hasAttribute("data-theme")).toBe(false);
  });

  it("works without handlers", () => {
    const { host } = mount();
    expect(() => click(q(host, "button.theme-toggle"))).not.toThrow();
  });
});
