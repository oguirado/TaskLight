import { describe, expect, it } from "vitest";
import { googleButtonState } from "../../../../src/app/shell_helpers";

describe("R94 Google button state", () => {
  it.each([undefined, "booting", "blocked"])("is inert while the host is %s", (kind) => {
    expect(googleButtonState(kind, false)).toEqual({ disabled: true, text: "Sign in with Google" });
  });
  it.each(["ready", "degraded"])("is enabled once boot settled (%s)", (kind) => {
    expect(googleButtonState(kind, false)).toEqual({ disabled: false, text: "Sign in with Google" });
  });
  it("says who is signed in instead of offering sign-in again", () => {
    expect(googleButtonState("ready", true)).toEqual({ disabled: true, text: "Signed in with Google" });
  });
});

import { deviceDownloadText, resolveDevicePhase } from "../../../../src/app/shell_helpers";
describe("R94 device status reports only the model's own state", () => {
  it.each([["downloading", "Downloading…"], ["initialized", "Ready"], ["failed", "Not available in this browser"], ["idle", ""], [undefined, ""]] as const)(
    "%s -> %j", (state, text) => { expect(deviceDownloadText(resolveDevicePhase(state, false))).toBe(text); });
});
