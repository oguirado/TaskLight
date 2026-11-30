import { afterEach, describe, expect, it, vi } from "vitest";
import { readTheme, writeTheme } from "../../../../src/ui/theme_store";

afterEach(() => { vi.unstubAllGlobals(); try { localStorage.clear(); } catch { /* jsdom */ } });

const system = (dark: boolean) => vi.stubGlobal("matchMedia", (q: string) => ({ matches: dark && q.includes("dark"), media: q }));

describe("theme follows the system until the visitor chooses", () => {
  it("dark system, no stored choice -> dark", () => { system(true); expect(readTheme()).toBe("dark"); });
  it("light system, no stored choice -> light", () => { system(false); expect(readTheme()).toBe("light"); });
  it("an explicit choice wins over the system", () => { system(true); writeTheme("light"); expect(readTheme()).toBe("light"); });
  it("no matchMedia -> light", () => { vi.stubGlobal("matchMedia", undefined); expect(readTheme()).toBe("light"); });
});

describe("theme with blocked storage", () => {
  it("still follows a dark system when localStorage throws", () => {
    system(true);
    vi.stubGlobal("localStorage", { getItem: () => { throw new Error("SecurityError"); }, setItem: () => undefined });
    expect(readTheme()).toBe("dark");
  });
});

import { onSystemThemeChange, themeFollowsSystem } from "../../../../src/ui/theme_store";
describe("live system theme changes", () => {
  it("notifies on change and unsubscribes", () => {
    let listener: (() => void) | null = null;
    vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener: (_: string, cb: () => void) => { listener = cb; }, removeEventListener: () => { listener = null; } }));
    let calls = 0;
    const off = onSystemThemeChange(() => { calls += 1; });
    (listener as unknown as () => void)();
    expect(calls).toBe(1);
    off();
    expect(listener).toBeNull();
  });
  it("follows the system only until the visitor chooses", () => {
    expect(themeFollowsSystem()).toBe(true);
    writeTheme("dark");
    expect(themeFollowsSystem()).toBe(false);
  });
});

describe("older browsers with addListener only", () => {
  it("uses addListener/removeListener when addEventListener is missing", () => {
    let listener: (() => void) | null = null;
    vi.stubGlobal("matchMedia", () => ({ matches: false, addListener: (cb: () => void) => { listener = cb; }, removeListener: () => { listener = null; } }));
    let calls = 0;
    const off = onSystemThemeChange(() => { calls += 1; });
    (listener as unknown as () => void)();
    expect(calls).toBe(1);
    off();
    expect(listener).toBeNull();
  });
});
