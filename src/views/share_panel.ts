export interface SharePanelInput {
  room: string | null;
  shareUrl: string | null;
  busy: boolean;
  error: string | null;
  onPublish(): void;
  onRevoke(): void;
  onCopy(url: string): void;
}

const HEADING_ID = "share-panel-heading";

function element<K extends keyof HTMLElementTagNameMap>(
  doc: Document, tag: K, className: string, text?: string,
): HTMLElementTagNameMap[K] {
  const node = doc.createElement(tag);
  node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function action(
  doc: Document, className: string, label: string, disabled: boolean, onClick: () => void,
): HTMLButtonElement {
  const node = element(doc, "button", className, label);
  node.type = "button";
  node.disabled = disabled;
  node.addEventListener("click", onClick);
  return node;
}

/** Render the share controls for one room; the caller owns publishing and revocation. */
export function renderSharePanel(doc: Document, input: SharePanelInput): HTMLElement {
  const root = element(doc, "section", "share-panel");
  root.setAttribute("aria-labelledby", HEADING_ID);

  const header = element(doc, "header", "share-panel-header");
  const heading = element(doc, "h2", "share-panel-title", "Share this room");
  heading.id = HEADING_ID;
  header.append(heading);
  root.append(header);

  if (input.error !== null) {
    const alert = element(doc, "p", "share-panel-error", input.error);
    alert.setAttribute("role", "alert");
    root.append(alert);
  }

  if (input.room === null) {
    root.append(element(doc, "p", "share-panel-empty", "Open a room to share it."));
    return root;
  }

  const shareUrl = input.shareUrl;
  if (shareUrl === null) {
    root.append(element(
      doc, "p", "share-panel-note",
      "Anyone with the link can watch this room live, read-only. Private rooms cannot be shared.",
    ));
    root.append(action(doc, "share-panel-publish", "Create share link", input.busy, input.onPublish));
    return root;
  }

  const link = element(doc, "input", "share-panel-link");
  link.type = "text";
  link.readOnly = true;
  link.value = shareUrl;
  link.setAttribute("aria-label", "Share link");
  root.append(link);

  const actions = element(doc, "div", "share-panel-actions");
  actions.append(
    action(doc, "share-panel-copy", "Copy link", false, () => input.onCopy(shareUrl)),
    action(doc, "share-panel-revoke", "Stop sharing", false, input.onRevoke),
  );
  root.append(actions);
  return root;
}

/** Banner shown while the selected room is mirrored into a public share. */
export function renderShareBanner(doc: Document, room: string): HTMLElement {
  const banner = element(doc, "div", "share-banner", `Shared room ${room} — read-only, updates live`);
  banner.setAttribute("role", "status");
  return banner;
}
