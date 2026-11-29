import { afterEach, describe, expect, it, vi } from "vitest";
import type { WallViewId } from "../../../src/views";
import type { ViewId } from "../../../src/views/types";
import { vm } from "./fixture";
import { cleanup, key, mount, mountSpied, totalCalls } from "./helpers";

afterEach(cleanup);

// R78 V4: Wall 1, Memory 2, Agents 3. Agenda/Diary/Archive are deep-link only.
const KEYS: [string, WallViewId][] = [["1", "wall"], ["2", "memory"], ["3", "swarm"]];

describe("B12 keyboard", () => {
  it.each(KEYS)("key %s on the document calls onView(%s) once", (k, view) => {
    const { spies } = mountSpied();
    key(document.body, k);
    expect(spies.onView.mock.calls).toEqual([[view]]);
  });

  // A-U152: vertical tabs retain the Left/Right shortcuts. R83 has three tabs
  // (Wall, Memory, Agents); from Wall, Right/Down to Memory, Left/Up/End wrap to Agents.
  it.each([
    ["ArrowRight", "memory"], ["ArrowDown", "memory"], ["ArrowLeft", "swarm"],
    ["ArrowUp", "swarm"], ["Home", "wall"], ["End", "swarm"],
  ] as const)("tab %s selects and focuses %s", (value, view) => {
    const { host, handle, spies } = mountSpied(vm({ view: "wall" }));
    const button = host.querySelector<HTMLButtonElement>('button[data-nav="wall"]')!;
    button.focus();
    expect(key(button, value).defaultPrevented).toBe(true);
    expect(spies.onView).toHaveBeenCalledExactlyOnceWith(view);
    handle.update(vm({ view: view as ViewId })); // the wall also accepts "swarm" (WallViewId)
    const selected = host.querySelector<HTMLButtonElement>(`button[data-nav="${view}"]`)!;
    expect(document.activeElement).toBe(selected);
    expect(selected.tabIndex).toBe(0);
    expect(host.querySelectorAll('[role="tab"][tabindex="0"]')).toHaveLength(1);
    expect(totalCalls(spies)).toBe(1);
  });

  // A-U152: the panel supplies a keyboard route into the view through live refreshes.
  it("keeps focus on the selected panel across a background refresh", () => {
    const { host, handle } = mountSpied();
    const panel = host.querySelector<HTMLElement>('.view[role="tabpanel"]')!;
    expect(panel.tabIndex).toBe(0);
    panel.focus();
    handle.update(vm({ now: "12:34" }));
    expect(document.activeElement).toBe(document.getElementById(panel.id));
    expect((document.activeElement as HTMLElement).hidden).toBe(false);
  });

  // A-U152: the disclosure survives refresh and Escape returns focus to its opener.
  it("preserves an open navigation menu across refresh and closes it with Escape", () => {
    const { host, handle, spies } = mountSpied();
    const toggle = host.querySelector<HTMLButtonElement>(".nav-toggle")!;
    toggle.click();
    host.querySelector<HTMLButtonElement>('button[data-nav="memory"]')!.focus();
    handle.update(vm({ now: "12:34" }));
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    const focused = host.querySelector<HTMLButtonElement>('button[data-nav="memory"]')!;
    expect(document.activeElement).toBe(focused);
    expect(key(focused, "Escape").defaultPrevented).toBe(true);
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(host.querySelector(".navigation-panel")?.getAttribute("data-expanded")).toBe("false");
    expect(document.activeElement).toBe(toggle);
    expect(totalCalls(spies)).toBe(0);
  });

  // A-U152: number shortcuts retain their order and close an open disclosure. R78 V4: 3 selects Agents.
  it("shortcut 3 closes navigation and selects Agents once", () => {
    const { host, spies } = mountSpied();
    const toggle = host.querySelector<HTMLButtonElement>(".nav-toggle")!;
    toggle.click();
    key(toggle, "3");
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(spies.onView).toHaveBeenCalledExactlyOnceWith("swarm");
    expect(totalCalls(spies)).toBe(1);
  });

  it("works when dispatched straight at the document", () => {
    const { spies } = mountSpied();
    key(document, "3");
    expect(spies.onView.mock.calls).toEqual([["swarm"]]);
  });

  it("does not change the view itself (controlled)", () => {
    const { host } = mountSpied();
    key(document.body, "2");
    expect(host.querySelector(".app")?.getAttribute("data-view")).toBe("wall");
  });

  // A-R40: shortcut 5/6 was renumbered by R78 V4 to 2 (Memory) and 3 (Agents).
  it.each([["2", "memory"], ["3", "swarm"]])("shortcut %s selects %s", (k, view) => {
    const { spies } = mountSpied();
    key(document.body, k!);
    expect(spies.onView).toHaveBeenCalledExactlyOnceWith(view);
    expect(totalCalls(spies)).toBe(1);
  });

  it.each(["0", "9", "a", "Enter", "Tab", "ArrowRight", " ", "F1", "!", "Escape"])("other key %j does nothing", (k) => {
    const { spies } = mountSpied();
    key(document.body, k);
    expect(totalCalls(spies)).toBe(0);
  });

  it.each([["ctrlKey"], ["metaKey"], ["altKey"], ["shiftKey"]] as const)("a held modifier (%s) suppresses the shortcut", (mod) => {
    const { spies } = mountSpied();
    key(document.body, "1", { [mod]: true });
    key(document.body, "3", { [mod]: true });
    expect(spies.onView).not.toHaveBeenCalled();
  });

  it("a plain key after a modified one still works", () => {
    const { spies } = mountSpied();
    key(document.body, "2", { ctrlKey: true });
    key(document.body, "2");
    expect(spies.onView.mock.calls).toEqual([["memory"]]);
  });

  describe("ignored while focus is in an editable control", () => {
    const editable: [string, () => HTMLElement][] = [
      ["input", () => document.createElement("input")],
      ["input[type=search]", () => Object.assign(document.createElement("input"), { type: "search" })],
      ["textarea", () => document.createElement("textarea")],
      ["select", () => document.createElement("select")],
      ["contenteditable=true", () => { const d = document.createElement("div"); d.setAttribute("contenteditable", "true"); d.tabIndex = 0; return d; }],
      ["contenteditable (empty value)", () => { const d = document.createElement("div"); d.setAttribute("contenteditable", ""); d.tabIndex = 0; return d; }],
      ["contenteditable=plaintext-only", () => { const d = document.createElement("div"); d.setAttribute("contenteditable", "plaintext-only"); d.tabIndex = 0; return d; }],
    ];

    it.each(editable)("%s", (_n, make) => {
      const { spies } = mountSpied();
      const el = make();
      document.body.appendChild(el);
      el.focus();
      for (const [k] of KEYS) key(el, k);
      expect(spies.onView).not.toHaveBeenCalled();
    });

    it("an input INSIDE the host (e.g. future filter field) is also ignored", () => {
      const { host, spies } = mountSpied();
      const input = document.createElement("input");
      host.appendChild(input);
      input.focus();
      key(input, "2");
      expect(spies.onView).not.toHaveBeenCalled();
    });

    it("contenteditable=false is NOT editable: the shortcut still fires", () => {
      const { spies } = mountSpied();
      const d = document.createElement("div");
      d.setAttribute("contenteditable", "false");
      document.body.appendChild(d);
      key(d, "3");
      expect(spies.onView.mock.calls).toEqual([["swarm"]]);
    });

    it("a button, link or plain element keeps the shortcut working", () => {
      const { spies } = mountSpied();
      const b = document.createElement("button");
      document.body.appendChild(b);
      b.focus();
      key(b, "1");
      key(document.body, "2");
      expect(spies.onView.mock.calls).toEqual([["wall"], ["memory"]]);
    });

    it("after the editable loses focus the shortcut works again", () => {
      const { spies } = mountSpied();
      const input = document.createElement("input");
      document.body.appendChild(input);
      input.focus();
      key(input, "2");
      input.blur();
      key(document.body, "2");
      expect(spies.onView.mock.calls).toEqual([["memory"]]);
    });
  });

  it("is a no-op without handlers (does not throw)", () => {
    mount();
    expect(() => key(document.body, "1")).not.toThrow();
  });

  it("listens on host.ownerDocument: another document's events are ignored, its own are handled", () => {
    const other = document.implementation.createHTMLDocument("other");
    const spies = mountSpied().spies; // main document instance (must not react to `other`)
    const handler = vi.fn<(v: ViewId) => void>();
    mount(vm(), { onView: handler }, other);
    key(other, "2");
    expect(handler.mock.calls).toEqual([["memory"]]);
    expect(spies.onView).not.toHaveBeenCalled();
    key(document.body, "3");
    expect(handler).toHaveBeenCalledTimes(1);
    expect(spies.onView.mock.calls).toEqual([["swarm"]]);
  });

  it("each mounted wall reacts once per key press (two instances = two separate calls, no duplicates per instance)", () => {
    const a = mountSpied();
    const b = mountSpied();
    key(document.body, "1");
    expect(a.spies.onView).toHaveBeenCalledTimes(1);
    expect(b.spies.onView).toHaveBeenCalledTimes(1);
  });
});
