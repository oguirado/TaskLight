// R78 V2/V9: the Agents view must not contradict its own cards and must
// never paint an empty "Workspace:" label.
import { afterEach, describe, expect, it } from "vitest";
import type { PlanProjection } from "../../../../src/plan/types";
import { dataFixture, flush, mount, text, walls, type Data } from "../../u125/fixtures";

afterEach(() => {
  for (const wall of walls.splice(0)) wall.destroy();
  document.body.replaceChildren();
});

function registeredData(records: NonNullable<PlanProjection["agent_lifecycle"]>) {
  const data = dataFixture(); data.memory();
  const projection = data.real.plan("demo")!.projection;
  projection.agent_lifecycle = records;
  data.snapshot(projection); return data;
}

function workspaceLabels(root: HTMLElement): string[] {
  return [...root.querySelectorAll("p")]
    .map(p => p.textContent?.replace(/\s+/g, " ").trim() ?? "")
    .filter(t => t.startsWith("Workspace:"));
}

describe("R78 Agents view", () => {
  it("V9 a finished agent card suppresses the No agents deployed notice", async () => {
    const data: Data = registeredData({ alpha: { lifecycle: "finished", run_id: "r1", harness: "Fixture harness" } });
    const h = mount({ data }); await flush();
    const body = text(h.wallHost);
    expect(body).toContain("alpha");
    expect(body).not.toContain("No agents deployed");
  });

  it("V9 a failed agent card suppresses the No agents deployed notice", async () => {
    const data: Data = registeredData({ alpha: { lifecycle: "failed", run_id: "r1", harness: "Fixture harness" } });
    const h = mount({ data }); await flush();
    expect(text(h.wallHost)).toContain("alpha");
    expect(text(h.wallHost)).not.toContain("No agents deployed");
  });

  it("V9 an empty lifecycle map still shows the No agents deployed notice", async () => {
    const h = mount({ data: registeredData({}) }); await flush();
    expect(text(h.wallHost)).toContain("No agents deployed");
  });

  it("V2 an unknown workspace renders no empty Workspace label", async () => {
    const data = dataFixture([]);
    const h = mount({ data, status: { link: { kind: "linked", nonce: "s" }, rooms: [], synced: [] } });
    await flush();
    expect(workspaceLabels(h.wallHost)).toEqual([]);
  });

  it("V2 a healthy connected Agents view shows exactly one Workspace label", async () => {
    const data = dataFixture(); data.open();
    data.emit({ kind: "agent.lifecycle", state: "deployed", run_id: "r1", harness: "Fixture harness", op_id: "deploy-alpha-r78" });
    const h = mount({ data }); await flush();
    expect(text(h.wallHost)).toContain("alpha");
    expect(workspaceLabels(h.wallHost)).toEqual(["Workspace: demo"]);
  });
});
