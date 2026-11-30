export type Theme = "light" | "dark";
const KEY = "tasklight.theme";

export function readTheme(): Theme {
  try {
    const stored = globalThis.localStorage?.getItem(KEY);
    if (stored === "dark" || stored === "light") return stored;
  } catch { /* blocked storage: fall through to the system setting */ }
  // No explicit choice yet: follow the system setting.
  try {
    return globalThis.matchMedia?.("(prefers-color-scheme: dark)")?.matches === true ? "dark" : "light";
  } catch { return "light"; }
}

export function writeTheme(theme: Theme): void {
  try { globalThis.localStorage?.setItem(KEY, theme); } catch { /* switching works with blocked storage */ }
}

/** True when the visitor never chose a theme, so the system setting decides. */
export function themeFollowsSystem(): boolean {
  try {
    const stored = globalThis.localStorage?.getItem(KEY);
    return stored !== "dark" && stored !== "light";
  } catch { return true; }
}

/** Calls back when the system dark/light setting changes; returns an unsubscribe. */
export function onSystemThemeChange(cb: () => void): () => void {
  try {
    const mq = globalThis.matchMedia?.("(prefers-color-scheme: dark)");
    if (!mq || typeof mq.addEventListener !== "function") return () => undefined;
    mq.addEventListener("change", cb);
    return () => { try { mq.removeEventListener("change", cb); } catch { /* best effort */ } };
  } catch { return () => undefined; }
}
