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
