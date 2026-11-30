import { afterEach, describe, expect, it, vi } from "vitest";
import { startAgentWall } from "../../../../src/app/agent_wall";
import { clock, flush, roomFixture } from "../../u118/fixtures";
import { cleanup, deterministic, freeze, planFixture } from "../../u150/helpers";

deterministic();
afterEach(() => { while (cleanup.length) cleanup.pop()!(); document.body.replaceChildren(); vi.restoreAllMocks(); });

describe("R94 network line follows the browser at once", () => {
  it("shows Offline after an offline event, without waiting for the next refresh", async () => {
    const f = roomFixture(); f.rooms.clear(); f.rooms.set("demo", freeze(planFixture())); f.history.splice(0);
    const wallHost = document.createElement("div"), chatHost = document.createElement("div");
    document.body.append(wallHost, chatHost);
    const post = vi.fn(async () => ({ ok: true as const, id: "e-000000000000ffff", lamport: 65535 }));
    const wall = startAgentWall({ wallHost, chatHost, store: f.store, clock, userAgent: "operator",
      initialView: "wall", link: { post }, reviewer: { review: vi.fn(async () => undefined) } });
    cleanup.push(() => wall.destroy());
    await flush();
    const line = () => wallHost.querySelector('[data-network]')?.getAttribute("data-network");
    expect(line()).toBe("online");
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    window.dispatchEvent(new Event("offline"));
    expect(line()).toBe("offline");
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(true);
    window.dispatchEvent(new Event("online"));
    expect(line()).toBe("online");
    wall.destroy();
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    expect(() => window.dispatchEvent(new Event("offline"))).not.toThrow();
  });
});
