import { describe, expect, it } from "vitest";
import {
  SHARE_STOPPED_NOTICE,
  bootButtonClass,
  deviceDownloadText,
  isShareStoppedCode,
  renderShareStoppedNotice,
  resolveDevicePhase,
} from "../../../../src/app/shell_helpers";

describe("boot controls", () => {
  it("keeps sign-in primary and gives the device download a secondary class", () => {
    expect(bootButtonClass("primary")).toBe("boot-btn");
    expect(bootButtonClass("secondary")).toBe("boot-btn boot-btn-secondary");
    expect(bootButtonClass("secondary")).toContain("boot-btn");
    expect(bootButtonClass("secondary")).not.toBe(bootButtonClass("primary"));
  });
});

describe("device download status", () => {
  const cases: Array<[string | undefined, boolean, string]> = [
    ["initialized", false, "Ready"],
    ["failed", false, "Not available in this browser"],
    ["downloading", false, "Downloading…"],
    [undefined, true, "Downloading…"],
    [undefined, false, ""],
  ];

  it.each(cases)("model state %s with click %s reads '%s'", (modelState, requested, text) => {
    expect(deviceDownloadText(resolveDevicePhase(modelState, requested))).toBe(text);
  });

  it("keeps the finished result after another click", () => {
    expect(deviceDownloadText(resolveDevicePhase("initialized", true))).toBe("Ready");
  });
});

describe("stopped share link", () => {
  it.each(["share_revoked", "share_not_found", "bad_share"])("treats %s as a stopped share", (code) => {
    expect(isShareStoppedCode(code)).toBe(true);
  });

  it("ignores unrelated reader errors", () => {
    expect(isShareStoppedCode("unavailable")).toBe(false);
    expect(isShareStoppedCode("quota-exceeded")).toBe(false);
  });

  it("renders the owner explanation in the share banner area", () => {
    const banner = renderShareStoppedNotice(document);
    expect(SHARE_STOPPED_NOTICE).toBe("This share link was stopped by its owner.");
    expect(banner.textContent).toBe(SHARE_STOPPED_NOTICE);
    expect(banner.getAttribute("role")).toBe("status");
    expect(banner.classList.contains("share-banner")).toBe(true);
    expect(banner.querySelector("button")).toBeNull();
  });
});
