import { afterEach, describe, expect, it, vi } from "vitest";
import { startAgentWall } from "../../../../src/app/agent_wall";
import type { RoomSource } from "../../../../src/cloud/types";
import { clock, flush, roomFixture } from "../../u118/fixtures";
import { cleanup, deterministic, freeze, planFixture } from "../../u150/helpers";

deterministic();
afterEach(() => { while (cleanup.length) cleanup.pop()!(); document.body.replaceChildren(); });

async function labels(roomSource: RoomSource | undefined): Promise<string[]> {
  const f = roomFixture(); f.rooms.clear(); f.rooms.set("demo", freeze(planFixture())); f.history.splice(0);
  const wallHost = document.createElement("div"), chatHost = document.createElement("div");
  document.body.append(wallHost, chatHost);
  const post = vi.fn(async () => ({ ok: true as const, id: "e-000000000000ffff", lamport: 65535 }));
  // No bridge link: only the cloud reader can vouch for the feed.
  const wall = startAgentWall({ wallHost, chatHost, store: f.store, clock, userAgent: "operator",
    initialView: "wall", link: { post, state: () => ({ kind: "unlinked" }) },
    reviewer: { review: vi.fn(async () => undefined) },
    ...(roomSource === undefined ? {} : { roomSource }) } as unknown as Parameters<typeof startAgentWall>[0]);
  cleanup.push(() => wall.destroy());
  await flush();
  return [...wallHost.querySelectorAll(".wall-agent-chip")].map(node => (node.textContent ?? "").split(" · ").pop() ?? "");
}

describe("R90 liveness over a cloud or share feed", () => {
  it("without a link or cloud feed a fresh beat stays unproven", async () => {
    const out = await labels(undefined);
    expect(out.length).toBeGreaterThan(0);
    expect(out.every(t => t === "Liveness unknown")).toBe(true);
    expect(out.some(t => t.startsWith("Working"))).toBe(false);
  });

  it.each<[string, RoomSource]>([
    ["cloud", { kind: "cloud", signedIn: true }],
    ["share of the viewed room", { kind: "share", room: "demo" }],
  ])("a live %s feed shows a fresh beat as Working", async (_name, source) => {
    const out = await labels(source);
    expect(out.length).toBeGreaterThan(0);
    expect(out.every(t => t === "Working")).toBe(true);
  });

  it("a share of another room does not vouch for this room", async () => {
    const out = await labels({ kind: "share", room: "other-room" });
    expect(out.length).toBeGreaterThan(0);
    expect(out.every(t => t === "Liveness unknown")).toBe(true);
  });
});
