import { describe, expect, it } from "vitest";
import {
  DEVICE_STATUS_TIMEOUT_MS,
  deviceDownloadText,
  resolveDevicePhase,
  settleDeviceRequest,
  shareBannerText,
} from "../../../../src/app/shell_helpers";

describe("share banner wording", () => {
  it("keeps the live wording while the browser is online", () => {
    expect(shareBannerText("kitchen", true)).toBe(
      "Shared room kitchen — read-only, updates live",
    );
  });

  it("says it shows the last update while offline", () => {
    expect(shareBannerText("kitchen", false)).toBe(
      "Shared room kitchen — read-only, offline: showing the last update",
    );
  });

  it("names the room in both wordings and never repeats itself", () => {
    expect(shareBannerText("office", false)).toContain("Shared room office");
    expect(shareBannerText("office", true)).toContain("Shared room office");
    expect(shareBannerText("office", false)).not.toBe(shareBannerText("office", true));
  });
});

describe("device download pending status", () => {
  it("gives a silent download 20 s before the pending status clears", () => {
    expect(DEVICE_STATUS_TIMEOUT_MS).toBe(20 * 1000);
  });

  it("drops the pending click once the model reports a terminal state", () => {
    expect(settleDeviceRequest("initialized", true)).toBe(false);
    expect(settleDeviceRequest("failed", true)).toBe(false);
  });

  it("keeps the pending click while the answer is still unknown", () => {
    expect(settleDeviceRequest(undefined, true)).toBe(true);
    expect(settleDeviceRequest("downloading", true)).toBe(true);
    expect(settleDeviceRequest(undefined, false)).toBe(false);
  });

  it("clears the text when the pending click is dropped", () => {
    expect(deviceDownloadText(resolveDevicePhase(undefined, true))).toBe("Downloading…");
    const settled = settleDeviceRequest(undefined, false);
    expect(deviceDownloadText(resolveDevicePhase(undefined, settled))).toBe("");
  });

  it("keeps the terminal text even after a second click", () => {
    expect(deviceDownloadText(resolveDevicePhase("initialized", true))).toBe("Ready");
    expect(deviceDownloadText(resolveDevicePhase("failed", false))).toBe(
      "Not available in this browser",
    );
  });
});
