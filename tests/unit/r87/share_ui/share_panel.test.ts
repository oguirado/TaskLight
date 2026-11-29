// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { renderShareBanner, renderSharePanel } from "../../../../src/views/share_panel";
import type { SharePanelInput } from "../../../../src/views/share_panel";

function input(overrides: Partial<SharePanelInput> = {}): SharePanelInput {
  return {
    room: "demo-room",
    shareUrl: null,
    busy: false,
    error: null,
    onPublish: vi.fn(),
    onRevoke: vi.fn(),
    onCopy: vi.fn(),
    ...overrides,
  };
}

function must<T extends Element>(root: ParentNode, selector: string): T {
  const node = root.querySelector<T>(selector);
  if (node === null) throw new Error(`Missing element: ${selector}`);
  return node;
}

function buttonByText(root: ParentNode, label: string): HTMLButtonElement {
  const match = [...root.querySelectorAll("button")].find(node => node.textContent === label);
  if (match === undefined) throw new Error(`Missing button: ${label}`);
  return match;
}

describe("renderSharePanel", () => {
  it("labels the section with its heading", () => {
    const root = renderSharePanel(document, input());
    const heading = must<HTMLHeadingElement>(root, "h2");
    expect(root.tagName).toBe("SECTION");
    expect(heading.textContent).toBe("Share this room");
    expect(heading.id.length).toBeGreaterThan(0);
    expect(root.getAttribute("aria-labelledby")).toBe(heading.id);
  });

  it("asks the operator to open a room when none is selected", () => {
    const root = renderSharePanel(document, input({ room: null }));
    expect(must<HTMLElement>(root, ".share-panel-empty").textContent).toBe("Open a room to share it.");
    expect(root.querySelectorAll("button")).toHaveLength(0);
    expect(root.querySelector("input")).toBeNull();
  });

  it("explains read-only sharing and publishes on request", () => {
    const onPublish = vi.fn();
    const root = renderSharePanel(document, input({ onPublish }));
    expect(must<HTMLElement>(root, ".share-panel-note").textContent).toBe(
      "Anyone with the link can watch this room live, read-only. Private rooms cannot be shared.",
    );
    const publish = buttonByText(root, "Create share link");
    expect(publish.disabled).toBe(false);
    publish.click();
    expect(onPublish).toHaveBeenCalledTimes(1);
  });

  it("disables Create share link while busy", () => {
    const root = renderSharePanel(document, input({ busy: true }));
    expect(buttonByText(root, "Create share link").disabled).toBe(true);
  });

  it("shows the share link read-only with copy and revoke actions", () => {
    const onCopy = vi.fn();
    const onRevoke = vi.fn();
    const url = "share/AbC123xyz";
    const root = renderSharePanel(document, input({ shareUrl: url, onCopy, onRevoke }));

    const link = must<HTMLInputElement>(root, "input");
    expect(link.readOnly).toBe(true);
    expect(link.value).toBe(url);

    buttonByText(root, "Copy link").click();
    expect(onCopy).toHaveBeenCalledWith(url);

    buttonByText(root, "Stop sharing").click();
    expect(onRevoke).toHaveBeenCalledTimes(1);
    expect(root.querySelector(".share-panel-publish")).toBeNull();
  });

  it("shows errors in an alert and omits the region when there is none", () => {
    const failed = renderSharePanel(document, input({ error: "Publishing failed" }));
    const alert = must<HTMLElement>(failed, "[role='alert']");
    expect(alert.textContent).toBe("Publishing failed");

    const clean = renderSharePanel(document, input());
    expect(clean.querySelector("[role='alert']")).toBeNull();
  });

  it("keeps the error visible when no room is selected", () => {
    const root = renderSharePanel(document, input({ room: null, error: "Sign in to share" }));
    expect(must<HTMLElement>(root, "[role='alert']").textContent).toBe("Sign in to share");
  });

  it("builds nodes instead of parsing markup strings", () => {
    const source = readFileSync(resolve(__dirname, "../../../../src/views/share_panel.ts"), "utf8");
    expect(source).not.toContain("innerHTML");
  });
});

describe("renderShareBanner", () => {
  it("announces the shared room as a live status", () => {
    const banner = renderShareBanner(document, "demo-room");
    expect(banner.getAttribute("role")).toBe("status");
    expect(banner.textContent).toBe("Shared room demo-room — read-only, updates live");
  });
});
