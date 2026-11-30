/**
 * Hosted shell decisions kept out of hosting/src/main.ts so they can be tested:
 * the boot button weight, the device download status line, and the banner for a
 * share link the owner stopped.
 */

/** Class list for a boot control; only the primary action keeps the plain class. */
export function bootButtonClass(kind: "primary" | "secondary"): string {
  return kind === "secondary" ? "boot-btn boot-btn-secondary" : "boot-btn";
}

export type DeviceDownloadPhase = "idle" | "downloading" | "ready" | "unavailable";

const DEVICE_TEXT: Record<DeviceDownloadPhase, string> = {
  idle: "",
  downloading: "Downloading…",
  ready: "Ready",
  unavailable: "Not available in this browser",
};

/** Short status shown next to "Download device model"; empty when there is nothing to say. */
export function deviceDownloadText(phase: DeviceDownloadPhase): string {
  return DEVICE_TEXT[phase];
}

/**
 * Boot reports the device model state; a click reports intent. A terminal boot
 * answer wins (it is the result), otherwise a pending click reads as progress.
 */
export function resolveDevicePhase(modelState: string | undefined, requested: boolean): DeviceDownloadPhase {
  if (modelState === "initialized") return "ready";
  if (modelState === "failed") return "unavailable";
  if (modelState === "downloading") return "downloading";
  if (requested) return "downloading";
  return "idle";
}

/** How long a clicked download may stay silent before its pending status clears. */
export const DEVICE_STATUS_TIMEOUT_MS = 20_000;

/**
 * A terminal boot answer is the result of the download, so the pending click
 * flag drops; any other state keeps it while the request is still in flight.
 */
export function settleDeviceRequest(modelState: string | undefined, requested: boolean): boolean {
  if (modelState === "initialized" || modelState === "failed") return false;
  return requested;
}

export const SHARE_STOPPED_NOTICE = "This share link was stopped by its owner.";

/**
 * Banner wording for a shared room: the live line while connected, the
 * "last update" line while the browser is offline.
 */
export function shareBannerText(room: string, online: boolean): string {
  return online
    ? `Shared room ${room} — read-only, updates live`
    : `Shared room ${room} — read-only, offline: showing the last update`;
}

const SHARE_STOPPED_CODES: readonly string[] = ["share_revoked", "share_not_found", "bad_share"];

/** True when a share read failed because the link was stopped or never existed. */
export function isShareStoppedCode(code: string): boolean {
  return SHARE_STOPPED_CODES.includes(code);
}

/** Banner for a share that no longer serves a room; the page stays read-only. */
export function renderShareStoppedNotice(doc: Document): HTMLElement {
  const banner = doc.createElement("div");
  banner.className = "share-banner share-banner-stopped";
  banner.setAttribute("role", "status");
  banner.textContent = SHARE_STOPPED_NOTICE;
  return banner;
}

/**
 * R94 D-21/D-22: the Google button is inert until boot settles (an earlier click would be
 * ignored by boot), and once the visitor is signed in it says so instead of offering sign-in.
 */
export function googleButtonState(hostKind: string | undefined, signedInWithGoogle: boolean): { disabled: boolean; text: string } {
  if (signedInWithGoogle) return { disabled: true, text: "Signed in with Google" };
  if (hostKind === "ready" || hostKind === "degraded") return { disabled: false, text: "Sign in with Google" };
  return { disabled: true, text: "Sign in with Google" };
}
