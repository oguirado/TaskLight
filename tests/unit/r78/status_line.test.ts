// R78 V1: the host status line is a screen-reader live region, never visible raw text.
import { describe, expect, it } from "vitest";
import { renderHostState } from "../../../src/app/ui";

const mk = () => document.createElement("div");

describe("status line is visually hidden (V1)", () => {
  it("booting: hidden live region still announces booting", () => {
    const r = mk();
    renderHostState(r, { kind: "booting" });
    const live = r.querySelector('[aria-live]');
    expect(live, "live region exists").not.toBeNull();
    expect(live?.classList.contains("visually-hidden"), "live region is visually hidden").toBe(true);
    expect(live?.textContent?.toLowerCase()).toContain("boot");
    expect(r.querySelector("[role='alert']")).toBeNull();
  });

  it("ready: neutral Ready only, never uid/appCheck/device identifiers", () => {
    const r = mk();
    renderHostState(r, {
      kind: "ready", uid: "super-secret-uid-123", isAnonymous: true,
      appCheck: "recaptcha_enterprise", deviceModel: "initialized",
    });
    expect(r.textContent).toContain("Ready");
    expect(r.textContent).not.toContain("super-secret-uid-123");
    expect(r.textContent).not.toContain("recaptcha_enterprise");
    const live = r.querySelector('[aria-live]');
    expect(live?.classList.contains("visually-hidden"), "live region is visually hidden").toBe(true);
    expect(r.querySelector("[role='alert']")).toBeNull();
  });

  it("ready includes device-model state while still hiding uid and App Check", () => {
    const r = mk();
    renderHostState(r, {
      kind: "ready", uid: "super-secret-uid-123", isAnonymous: true,
      appCheck: "recaptcha_enterprise", deviceModel: "initialized",
    });
    expect(r.textContent).toMatch(/initialized/i);
    expect(r.textContent).toContain("Ready");
    expect(r.textContent).not.toContain("super-secret-uid-123");
    expect(r.textContent).not.toContain("recaptcha_enterprise");
    const live = r.querySelector('[aria-live]');
    expect(live?.classList.contains("visually-hidden"), "live region is visually hidden").toBe(true);
    expect(r.querySelector("[role='alert']")).toBeNull();
  });

  it("degraded: human sentence keeps AUTH_FAILED, is hidden without a shell status area", () => {
    const r = mk();
    renderHostState(r, { kind: "degraded", reason: "AUTH_FAILED", appCheck: "debug", deviceModel: "idle" });
    const alert = r.querySelector('[role="alert"]');
    expect(alert, "alert exists").not.toBeNull();
    expect(alert?.textContent).toContain("AUTH_FAILED");
    expect(alert?.classList.contains("visually-hidden"), "alert is visually hidden").toBe(true);
    expect(alert?.textContent).toMatch(/sign-in failed/i);
  });

  it("degraded: sentence lands in the shell status area when one exists", () => {
    const r = mk();
    const shell = document.createElement("div");
    shell.className = "rail-status";
    r.appendChild(shell);
    renderHostState(r, { kind: "degraded", reason: "AUTH_FAILED", appCheck: "debug", deviceModel: "idle" });
    const line = r.querySelector(".rail-status .host-status-line");
    expect(line, "sentence inside shell").not.toBeNull();
    expect(line?.textContent).toContain("AUTH_FAILED");
    expect(line?.classList.contains("visually-hidden"), "shell line stays visible").toBe(false);
  });

  it("re-render replaces the hidden line, never stacks", () => {
    const r = mk();
    renderHostState(r, { kind: "ready", uid: "u", isAnonymous: true, appCheck: "debug", deviceModel: "idle" });
    renderHostState(r, { kind: "ready", uid: "u", isAnonymous: true, appCheck: "debug", deviceModel: "idle" });
    expect(r.querySelectorAll("[aria-live]").length).toBe(1);
  });

  it("blocked keeps the reason code in a hidden alert and preserves replay content", () => {
    const r = mk();
    const fixture = document.createElement("section");
    fixture.id = "replay-fixture";
    fixture.textContent = "Replay fixture: 3 streams";
    const stale = document.createElement("span");
    stale.className = "stale-badge";
    stale.textContent = "stale 5m";
    r.append(fixture, stale);
    renderHostState(r, { kind: "blocked", reason: "CONFIG_INVALID" });
    expect(r.querySelector('[role="alert"]')?.textContent).toContain("CONFIG_INVALID");
    expect(r.querySelector("#replay-fixture")).not.toBeNull();
    expect(r.querySelector(".stale-badge")).not.toBeNull();
  });
});
