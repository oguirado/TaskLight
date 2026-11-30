import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { renderPhaseTaskCards, renderPlanBand } from "../../../../src/views/plan";
import type { NanoVerdictKind, PhaseGroupVM, PlanVM, StepVM, TaskVM } from "../../../../src/views/plan";

const source = { kind: "rules", ms: 0 } as const;

function step(over: Partial<StepVM> = {}): StepVM {
  return { microId: "T01.M01", label: "Import rows", state: "pending", accept: "Rows import", ...over };
}

function task(over: Partial<TaskVM> = {}): TaskVM {
  return {
    id: "plan:room-a:T01", taskId: "T01", workspace: "room-a", project: "CSV import", accent: "sky",
    title: "Import CSV", summary: "Record import progress", status: "idle", attention: "none",
    updated: "09:00", source, next: "", phaseId: "discovery", assignee: "owner", steps: [step()], ...over,
  };
}

function plan(over: Partial<PlanVM> = {}): PlanVM {
  return {
    id: "p1", title: "CSV delivery", templateId: "neutral", templateHash: "fixture-hash", phaseId: "discovery",
    phases: [{ id: "discovery", label: "Discovery", active: true }, { id: "build", label: "Build", active: false }],
    doneCount: 0, totalCount: 1, progressPct: 0, agents: [{ agent: "owner", active: false }], ...over,
  };
}

const populated: PhaseGroupVM = { phaseId: "discovery", label: "Discovery", active: true, tasks: [task()] };

describe("empty phase groups", () => {
  it("collapse into one muted line in plan order", () => {
    const wrap = renderPhaseTaskCards(document, [
      populated,
      { phaseId: "design", label: "Design", active: false, tasks: [] },
      { phaseId: "release", label: "Release", active: false, tasks: [] },
    ]);
    const headers = [...wrap.querySelectorAll(".phase-header")].map((n) => n.textContent);
    expect(headers).toHaveLength(1);
    expect(headers[0]).toContain("Discovery");
    expect(wrap.querySelectorAll(".phase-group")).toHaveLength(1);
    expect(wrap.querySelector('[data-phase-id="design"]')).toBeNull();
    expect(wrap.querySelector('[data-phase-id="discovery"] .task')).not.toBeNull();
    const empty = wrap.querySelectorAll(".phase-empty");
    expect(empty).toHaveLength(1);
    expect(empty[0]!.textContent).toBe("No tasks yet in: Design, Release");
  });

  it("stay silent when every phase has tasks", () => {
    const wrap = renderPhaseTaskCards(document, [
      populated,
      { phaseId: "build", label: "Build", active: false, tasks: [task({ id: "plan:room-a:T02", taskId: "T02" })] },
    ]);
    expect(wrap.querySelector(".phase-empty")).toBeNull();
    expect(wrap.querySelectorAll(".phase-group")).toHaveLength(2);
  });
});

describe("task health chip", () => {
  const verdicts: readonly (readonly [NanoVerdictKind, string])[] = [
    ["on_track", "On track"],
    ["drift", "Drift"],
    ["needs_user", "Review request"],
  ];

  it.each(verdicts)("renders %s as plain words", (verdict, expected) => {
    const wrap = renderPhaseTaskCards(document, [{
      phaseId: "discovery", label: "Discovery", active: true,
      tasks: [task({ nanoVerdict: { verdict, reason: "Two steps still open", source } })],
    }]);
    const badge = wrap.querySelector(".nano-verdict .verdict-badge");
    expect(badge).not.toBeNull();
    expect(badge!.textContent).toBe(expected);
    expect(badge!.getAttribute("data-verdict")).toBe(verdict);
    expect(wrap.querySelector(".verdict-reason")!.textContent).toBe("Two steps still open");
    expect(wrap.textContent).not.toContain(verdict);
  });

  it("never splits the chip mid-word", () => {
    const css = readFileSync(resolve(__dirname, "../../../../styles/plan.css"), "utf8");
    expect(css).toMatch(/\.verdict-badge\s*\{[^}]*white-space:\s*nowrap/);
    expect(css).toMatch(/\.verdict-badge\s*\{[^}]*flex:\s*0 0 auto/);
  });
});
