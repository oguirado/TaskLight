import type { HostState } from "./types";

/** Project visually-hidden utility (see styles/views.css); hidden content stays available to assistive technology. */
const HIDDEN_CLASS = "visually-hidden";
const SHELL_STATUS_SELECTOR = ".rail-status";
const SHELL_LINE_CLASS = "host-status-line";

/** Collects the replay fixture + stale badge so B16 content survives a state re-render. */
function collectReplayNodes(root: HTMLElement): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>("#replay-fixture, .stale-badge")];
}

/**
 * Renders state into root. V1: the old raw status line ("Booting…", "Ready <uid> <appCheck> <deviceModel>",
 * "Degraded: …") is debug output and must not be painted as visible text, so state lives in a visually hidden
 * live region. Identifiers (uid, App Check values) are never rendered; the device-model state is not an
 * identifier and stays in the hidden ready text, e.g. "Ready · device model initialized".
 * blocked/degraded keep their reason code inside a human sentence: visible inside the shell status area (.rail-status)
 * when one exists in root, otherwise in a visually hidden alert. B16: replay/stale content is preserved
 * (existing nodes re-attached, or a visually hidden fixture rendered) instead of blanking.
 */
export function renderHostState(root: HTMLElement, s: HostState): void {
  const preserved = collectReplayNodes(root);
  const shell = root.querySelector<HTMLElement>(SHELL_STATUS_SELECTOR);
  // Re-render replaces, never stacks: drop every child except the shell status area and preserved B16 nodes.
  for (const node of [...root.childNodes]) {
    if (node === shell) continue;
    if (node instanceof HTMLElement && preserved.includes(node)) continue;
    node.remove();
  }
  // Any sentence a previous state wrote into the shell is replaced by this render.
  shell?.querySelector(`.${SHELL_LINE_CLASS}`)?.remove();

  if (s.kind === "blocked" || s.kind === "degraded") {
    const sentence =
      s.kind === "blocked"
        ? `Setup blocked (${s.reason}). Check the setup guide and retry.`
        : `Sign-in failed (${s.reason}). Showing local content only.`;
    if (shell !== null) {
      const el = document.createElement("p");
      el.className = SHELL_LINE_CLASS;
      el.setAttribute("role", "alert");
      el.textContent = sentence;
      shell.appendChild(el);
    } else {
      const el = document.createElement("div");
      el.className = HIDDEN_CLASS;
      el.setAttribute("role", "alert");
      el.textContent = sentence;
      root.appendChild(el);
    }
    if (root.querySelector("#replay-fixture") === null || root.querySelector(".stale-badge") === null) {
      const fixture = document.createElement("section");
      fixture.id = "replay-fixture";
      fixture.className = HIDDEN_CLASS;
      fixture.textContent = "Replay fixture: replay of the last session (stale content shown while cloud is unavailable)";
      root.appendChild(fixture);
      const stale = document.createElement("span");
      stale.className = `stale-badge ${HIDDEN_CLASS}`;
      stale.textContent = "stale";
      root.appendChild(stale);
    }
    return;
  }
  if (s.kind === "booting") {
    const el = document.createElement("div");
    el.className = HIDDEN_CLASS;
    el.setAttribute("role", "status");
    el.setAttribute("aria-live", "polite");
    el.textContent = "Booting…";
    root.appendChild(el);
    return;
  }
  // Ready carries no identifiers: hidden "Ready · device model <state>" for assistive tech only.
  const el = document.createElement("div");
  el.className = HIDDEN_CLASS;
  el.setAttribute("role", "status");
  el.setAttribute("aria-live", "polite");
  el.textContent = `Ready · device model ${s.deviceModel}`;
  root.appendChild(el);
}
