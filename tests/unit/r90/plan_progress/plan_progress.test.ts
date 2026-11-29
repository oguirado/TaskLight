import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { renderPlanBand } from "../../../../src/views/plan";
import { plan } from "../../u91/fixtures";

describe("plan header progress bar", () => {
  it.each([[0, 4, "0%"], [1, 2, "50%"], [3, 3, "100%"]])("fill width follows %i of %i done", (done, total, expected) => {
    const band = renderPlanBand(document, { ...plan(), doneCount: done, totalCount: total });
    const track = band.querySelector('[role="progressbar"][aria-label="Overall progress"]')!;
    expect(track.getAttribute("aria-valuenow")).toBe(expected.replace("%", ""));
    const fill = track.querySelector<HTMLElement>(".progress-fill")!;
    expect(fill.style.getPropertyValue("--p")).toBe(expected);
  });

  it("header track is wide and tall enough to read", () => {
    const css = readFileSync(resolve(__dirname, "../../../../styles/plan.css"), "utf8");
    expect(css).toMatch(/\.plan-band-head \.progress-track\s*\{[^}]*min-inline-size:\s*96px[^}]*height:\s*8px/);
  });
});
