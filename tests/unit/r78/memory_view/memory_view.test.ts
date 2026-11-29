import { afterEach, describe, expect, it } from "vitest";
import { renderMemoryView } from "../../../../src/views/memory";

const COMMAND = `python3 -m bridge.room call room_export --json '{"room":"demo","agent":"worker-a","what":"memory"}'`;
const NOTE =
  "Run this command in the configured checkout with CW_HOME. It returns Markdown and does not automatically save a file.";

function sections(): Array<Record<string, unknown>> {
  return [
    { id: "decisions", label: "Decisions", text: "Use the stable API.", required: false, empty: false, rev: 1, by: "builder", changedAt: "2026-11-15 09:00", maxChars: 2000 },
    { id: "goal", label: "Goal", text: "Ship the wall.", required: true, empty: false, rev: 3, by: "alice", changedAt: "2026-11-15 10:00", maxChars: 2000 },
  ];
}
function render(over: Record<string, unknown> = {}): HTMLElement {
  const root = renderMemoryView(document, {
    room: "demo",
    sections: sections(),
    history: {
      goal: [
        { rev: 2, by: "bob", ts: 1000, text: "Draft the wall." },
        { rev: 3, by: "alice", ts: 2000, text: "Ship the wall." },
      ],
    },
    ...over,
  } as unknown as Parameters<typeof renderMemoryView>[1]);
  document.body.append(root);
  return root;
}

afterEach(() => { document.body.replaceChildren(); });

describe("R78 memory view (V13 / J-09)", () => {
  it("leads with the Goal section and its revision history", () => {
    const root = render();
    const panels = [...root.querySelectorAll(".memory-panel")];
    expect(panels.map(p => p.getAttribute("data-section-id"))).toEqual(["goal", "decisions"]);
    const goal = panels[0]!;
    expect(goal.querySelector(".memory-label")!.textContent).toBe("Goal");
    expect(goal.querySelector(".memory-text")!.textContent).toBe("Ship the wall.");
    const history = goal.querySelector<HTMLDetailsElement>("details.memory-history")!;
    history.open = true;
    expect(history.textContent).toContain("Revision 3");
    expect(history.textContent).toContain("Ship the wall.");
    expect(history.textContent).toContain("Draft the wall.");
  });

  it("collapses the export command under closed Developer details, text unchanged", () => {
    const root = render();
    const details = root.querySelector<HTMLDetailsElement>("details.memory-export-details")!;
    expect(details, "Developer details disclosure").not.toBeNull();
    expect(details.querySelector("summary")!.textContent).toBe("Developer details");
    expect(details.open).toBe(false);
    const field = details.querySelector(".memory-export-command") as HTMLTextAreaElement;
    expect(field.value).toBe(COMMAND);
    expect(field.readOnly).toBe(true);
    expect(field.getAttribute("aria-label")).toBe("Memory export command");
    expect(details.textContent).toContain(NOTE);
    const outside = [...root.querySelectorAll("*")].filter(n => !details.contains(n));
    const outsideText = outside.map(n => n.textContent ?? "").join("\n");
    expect(outsideText).not.toContain("room_export");
    expect(outsideText).not.toContain("CW_HOME");
    expect(root.querySelector(".memory-export-command")).toBe(field);
    expect(root.lastElementChild).toBe(details);
  });

  it("keeps the command-unavailable state inside the closed disclosure", () => {
    const root = render({ room: undefined });
    const details = root.querySelector<HTMLDetailsElement>("details.memory-export-details")!;
    expect(details, "Developer details disclosure").not.toBeNull();
    expect(details.querySelector("summary")!.textContent).toBe("Developer details");
    expect(details.open).toBe(false);
    expect(details.textContent).toContain("Command unavailable");
    expect(details.querySelector("input, textarea, select")).toBeNull();
  });

  it("keeps Goal first even when it arrives after 12 other sections", () => {
    const others = Array.from({ length: 12 }, (_, i) => ({
      id: `other-${i}`, label: `Other ${i}`, text: `Other text ${i}`, rev: 1, by: "builder", changedAt: "2026-11-15 09:00",
    }));
    const goal = { id: "goal", label: "Goal", text: "Ship the wall.", rev: 3, by: "alice", changedAt: "2026-11-15 10:00" };
    const root = render({ sections: [...others, goal] });
    const panels = [...root.querySelectorAll(".memory-panel")];
    expect(panels.length).toBe(12);
    expect(panels[0]!.getAttribute("data-section-id")).toBe("goal");
    expect(panels[0]!.querySelector(".memory-label")!.textContent).toBe("Goal");
    expect(panels[0]!.querySelector("details.memory-history")!.textContent).toContain("Ship the wall.");
  });

  it("renders no deployment guidance", () => {
    const root = render();
    const viewText = root.textContent ?? "";
    expect(viewText).not.toContain("No agents deployed");
    expect(viewText).not.toMatch(/harness/i);
    expect(viewText).not.toMatch(/deploy/i);
  });
});
