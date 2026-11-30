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

export const SHARE_STOPPED_NOTICE = "This share link was stopped by its owner.";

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
