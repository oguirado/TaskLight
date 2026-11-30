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
