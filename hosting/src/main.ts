/// <reference types="vite/client" />
// U38 G4: the hosted wall loads its stylesheets (tokens first, wall before
// views so views win the cascade, agents last).
import "../../styles/tokens.css";
import "../../styles/wall.css";
import "../../styles/views.css";
import "../../styles/plan.css";
import "../../styles/swarm.css";
import "../../styles/model_selector.css";
import "../../styles/agents.css";
import { boot, onGoogleSignIn, onUserActivation } from "../../src/app/boot";
import type { BootAuthInfo } from "../../src/app/boot";
import { createRoomMirror } from "../../src/cloud/room_mirror";
import { createRoomReader } from "../../src/cloud/room_reader";
import type { FirestoreRoomPort, RoomFloor, RoomMirror, RoomReader, RoomSource } from "../../src/cloud/types";
import {
  createRoomIngestion,
  generateShareId,
  loadShareId,
  saveShareId,
  selectRoomSource,
  shareIdFromSearch,
  shouldStartReader,
  HELLO_TIMEOUT_MS,
} from "../../src/cloud/source_select";
import type { ShareStorage } from "../../src/cloud/source_select";
import { renderShareBanner, renderSharePanel } from "../../src/views/share_panel";
import { createConnector } from "../../src/app/connector";
import { createAgentLink } from "../../src/app/agent_link";
import type { RoomGapFrame, RoomSyncErrorCode, RoomSyncedFrame } from "../../src/app/agent_link";
import { createAgentStore } from "../../src/app/agent_store";
import { createSyncNotice } from "../../src/views/sync_notice";
import * as Plan from "../../src/plan";
import { createDriftReviewer, driftPortFromFactory } from "../../src/app/agent_drift";
import { createPlanWiring } from "../../src/app/plan_wiring";
import type { PlanWiring, RoomPlanSnapshot } from "../../src/app/plan_wiring";
import { getTemplateMemorySections, resolveStarterTemplate } from "../../src/app/starter_templates";
import type { DriftVerdict, RoomEvent } from "../../src/agents/types";
import { buildPlanSnapshots } from "../../src/app/plan_snapshots";
import { createModelServices } from "../../src/app/model_services";
import type { ModelServices } from "../../src/app/model_services";
import { attachModelChannel } from "../../src/app/model_port";
import type { ModelChannel } from "../../src/app/model_port";
import { createModelSheet, effectiveId } from "../../src/ui/model_selector";
import type { ModelSheetIntent } from "../../src/ui/model_selector";
import type { Announcer } from "../../src/ui/types";
import { FIREBASE_IDS } from "../../src/providers/types";
import type { ModelSelection, ProviderDescriptor } from "../../src/providers/types";
import { startAgentWall } from "../../src/app/agent_wall";
import type { AgentWall } from "../../src/app/agent_wall";
import { createLiaisonController } from "../../src/app/liaison";
import type { LiaisonInput, LiaisonProviderPort } from "../../src/app/liaison";
import { mountLiaisonPanel } from "../../src/agentsui/liaison_panel";
import type { LiaisonPanelHandle } from "../../src/agentsui/liaison_panel";
import { isPlaceholderConfig } from "../../src/app/firebase-config.public";
import { readHostEnv } from "../../src/app/index";
import {
  googleButtonState,
  bootButtonClass,
  deviceDownloadText,
  isShareStoppedCode,
  renderShareStoppedNotice,
  resolveDevicePhase,
  shareBannerText,
} from "../../src/app/shell_helpers";
import { renderHostState } from "../../src/app/ui";
import type { Clock, FirebasePorts, HybridPort, HostState, RuntimePort, WallPortState } from "../../src/app/types";
import type { ModelFactory } from "../../src/ai/types";
import type { FirebaseApp } from "firebase/app";

const isProd = import.meta.env.MODE === "production";

// Cherry-pick env fields; never hand the whole import.meta.env to the bundle.
// The debug token is dev-only: in production the branch is constant-folded so
// no value is baked into the prod output (B5).
const env = readHostEnv(
  {
    MODE: import.meta.env.MODE as string,
    VITE_RECAPTCHA_SITE_KEY: import.meta.env.VITE_RECAPTCHA_SITE_KEY as string | undefined,
    VITE_APPCHECK_DEBUG_TOKEN: isProd
      ? ""
      : (import.meta.env.VITE_APPCHECK_DEBUG_TOKEN as string | undefined),
    VITE_EXTENSION_ORIGINS: import.meta.env.VITE_EXTENSION_ORIGINS as string | undefined,
    VITE_USE_LIMITED_USE_TOKENS: import.meta.env.VITE_USE_LIMITED_USE_TOKENS as string | undefined,
  },
  window.location.origin,
);

// Wire real Firebase/U06 ports only when the public config carries real values:
// in a placeholder build the production bundle stays Firebase-free (B5/O13) and
// boot fails closed on CONFIG_INVALID before any port is touched. The Vite
// production define (__U22_FIREBASE_REAL__) is computed from the shipped
// config file; without it (dev/test) the runtime config decides.
declare const __U22_FIREBASE_REAL__: boolean;
const WIRE_REAL =
  typeof __U22_FIREBASE_REAL__ === "boolean"
    ? __U22_FIREBASE_REAL__
    : !isPlaceholderConfig(env.firebaseConfig);

const root = document.getElementById("wall");
if (root === null) throw new Error("wall root missing");

/* R87 cloud rooms: boot (bottom of file) reports the Firebase app + user here;
 * the wall block below installs the handler that builds the mirror/reader. */
const loadStartedAt = Date.now();
const shareParam = shareIdFromSearch(window.location.search);
const shareMode = shareParam !== null;
let cloudUser: { uid: string; isAnonymous: boolean } | null = null;
let onCloudAuth: (info: BootAuthInfo) => void = () => undefined;
const safeShareStorage = (): ShareStorage | null => {
  try { return window.localStorage; } catch { return null; }
};

// U52: the only global-timer site; every other timer flows through this clock.
const wallClock: Clock = {
  now: () => Date.now(),
  // Global timers are numbers in the browser; under Node they are Timeout objects.
  setTimeout: (fn, ms) => setTimeout(fn, ms) as unknown as number,
  clearTimeout: (id) => clearTimeout(id as unknown as ReturnType<typeof setTimeout>),
  setInterval: (fn, ms) => setInterval(fn, ms) as unknown as number,
  clearInterval: (id) => clearInterval(id as unknown as ReturnType<typeof setInterval>),
};

// U52 model channel bus: fans out to the latest attached RuntimePort, so the
// page transport follows reconnects while staying silent before any hello.
const busFrameCbs = new Set<(f: unknown) => void>();
const busResetCbs = new Set<() => void>();
const busOff = new Map<(f: unknown) => void, Set<() => void>>();
const busResetOff = new Map<() => void, Set<() => void>>();
let latestModelChannel: ModelChannel | null = null;
const detachLatest = (): void => {
  for (const set of busOff.values()) {
    for (const o of [...set]) {
      try { o(); } catch { /* ignore */ }
    }
  }
  for (const set of busResetOff.values()) {
    for (const o of [...set]) {
      try { o(); } catch { /* ignore */ }
    }
  }
  busOff.clear();
  busResetOff.clear();
};
const bindBusTo = (ch: ModelChannel): void => {
  // Replacement is atomic: detach the previous port's subscriptions first so
  // stale frames or disconnects cannot leak into the new port, then
  // synchronously reset consumers before any new hello can arrive.
  detachLatest();
  latestModelChannel = ch;
  for (const cb of [...busResetCbs]) {
    try { cb(); } catch { /* host callback must not break binding */ }
  }
  for (const cb of busFrameCbs) {
    const off = ch.onFrame(cb);
    let set = busOff.get(cb);
    if (set === undefined) {
      set = new Set();
      busOff.set(cb, set);
    }
    set.add(off);
  }
  for (const cb of busResetCbs) {
    const off = ch.onReset(cb);
    let set = busResetOff.get(cb);
    if (set === undefined) {
      set = new Set();
      busResetOff.set(cb, set);
    }
    set.add(off);
  }
};
const modelBus: ModelChannel = {
  send: (frame: object): boolean => (latestModelChannel !== null ? latestModelChannel.send(frame) : false),
  onFrame: (cb: (f: unknown) => void): (() => void) => {
    busFrameCbs.add(cb);
    let off: (() => void) | null = null;
    if (latestModelChannel !== null) {
      off = latestModelChannel.onFrame(cb);
      let set = busOff.get(cb);
      if (set === undefined) {
        set = new Set();
        busOff.set(cb, set);
      }
      set.add(off);
    }
    return () => {
      busFrameCbs.delete(cb);
      const set = busOff.get(cb);
      if (set !== undefined) {
        for (const o of [...set]) { try { o(); } catch { /* ignore */ } }
        busOff.delete(cb);
      }
    };
  },
  onReset: (cb: () => void): (() => void) => {
    busResetCbs.add(cb);
    if (latestModelChannel !== null) {
      const off = latestModelChannel.onReset(cb);
      let set = busResetOff.get(cb);
      if (set === undefined) {
        set = new Set();
        busResetOff.set(cb, set);
      }
      set.add(off);
    }
    return () => {
      busResetCbs.delete(cb);
      const set = busResetOff.get(cb);
      if (set !== undefined) {
        for (const o of [...set]) { try { o(); } catch { /* ignore */ } }
        busResetOff.delete(cb);
      }
    };
  },
};

// State renders into its own child so the trusted controls survive re-renders.
const stateRoot = document.createElement("div");
stateRoot.id = "wall-state";
root.appendChild(stateRoot);

// U38 V4: boot controls render as styled buttons inside the rail status
// area (`.rail-status`), not as raw elements on top of the page. The wall
// re-renders replace the rail, so a MutationObserver re-anchors the
// controls after every render.
const controls = document.createElement("div");
controls.className = "boot-controls";
const googleBtn = document.createElement("button");
googleBtn.type = "button";
googleBtn.className = "boot-btn";
googleBtn.textContent = "Sign in with Google";
// R94 D-21: inert until boot settles; an earlier click would be silently ignored.
let hostKindNow: string | undefined;
let signedInWithGoogle = false;
const renderGoogleBtn = (): void => {
  const st = googleButtonState(hostKindNow, signedInWithGoogle);
  googleBtn.disabled = st.disabled;
  if (googleBtn.textContent !== st.text) googleBtn.textContent = st.text;
};
renderGoogleBtn();
googleBtn.addEventListener("click", (ev) => {
  void onGoogleSignIn(ev.isTrusted);
});
const deviceBtn = document.createElement("button");
deviceBtn.type = "button";
// U94 L4: sign-in is the only primary action; the device download is secondary
// and reports its own progress/result on a short status line next to it.
deviceBtn.className = bootButtonClass("secondary");
deviceBtn.textContent = "Download device model";
const deviceStatus = document.createElement("span");
deviceStatus.className = "boot-status";
deviceStatus.id = "boot-device-status";
deviceStatus.setAttribute("role", "status");
deviceStatus.setAttribute("aria-live", "polite");
deviceStatus.hidden = true;
deviceBtn.setAttribute("aria-describedby", deviceStatus.id);
// The status reports only what the model itself says (downloading, ready, unavailable);
// a click with no model answer shows nothing rather than a guess.
const renderDeviceStatus = (): void => {
  const text = deviceDownloadText(resolveDevicePhase(deviceModelState, false));
  // Reveal the live region before writing so the new text is announced.
  deviceStatus.hidden = text === "";
  if (deviceStatus.textContent === text) return;
  deviceStatus.textContent = text;
};
deviceBtn.addEventListener("click", (ev) => {
  renderDeviceStatus();
  void onUserActivation(ev.isTrusted);
});
controls.appendChild(googleBtn);
controls.appendChild(deviceBtn);
controls.appendChild(deviceStatus);
// U42: with the placeholder Firebase config the buttons cannot do anything (no Firebase
// project), so they are not shown; the "Gemini Nano: checking…" status line stays.
const SHOW_BOOT_CONTROLS = WIRE_REAL;
const ensureBootControls = (): void => {
  if (!SHOW_BOOT_CONTROLS) {
    if (controls.parentNode !== null) controls.remove();
    return;
  }
  const railStatus = root.querySelector(".rail-status");
  if (railStatus !== null) {
    if (controls.parentNode !== railStatus) railStatus.appendChild(controls);
  } else if (controls.parentNode !== root) {
    root.appendChild(controls);
  }
};
ensureBootControls();
new MutationObserver(ensureBootControls).observe(root, { childList: true, subtree: true });

// Connector (T2 postMessage path). Payloads go only to the sink; never logged.
const connector = createConnector(
  env,
  { accept: () => undefined },
  () => Date.now(),
);
window.addEventListener("message", (ev) => {
  const target = ev.source as {
    postMessage(msg: unknown, targetOrigin: string): void;
  } | null;
  connector.onMessage({
    origin: ev.origin,
    data: ev.data,
    source: target === null ? null : { postMessage: (msg, to) => { target.postMessage(msg, to); } },
  });
});

// U06 is the sole caller of getAI; the wall hands it the attested app via this port.
let fb: FirebasePorts | null = null;
let hy: HybridPort | null = null;
/** Set by hy.create from the attested app; the drift reviewer reads it lazily. */
let driftFactory: ModelFactory | null = null;
let deviceModelState: string | undefined;
/** U52 model services; built inside hy.create, null when construction fails (F4). */
let services: ModelServices | null = null;
let refreshLiaison = (): void => undefined;
let offModelSheet: (() => void) | undefined;
let activeModelRoom: string | undefined;
let roomFloorForModels: (room: string) => unknown = () => undefined;
let refreshModelsWall = (): void => undefined;
let sheetReady = false;

// Host floors and registry resolution are the authority; network reachability
// and the selected chat task cannot grant room permissions.
function modelAvailability(room: string | undefined = activeModelRoom): string {
  if (services === null) return "Models unavailable";
  const floor = room === undefined ? undefined : roomFloorForModels(room);
  const tier = floor === "ONLY_ON_DEVICE" ? "private"
    : floor === "PREFER_ON_DEVICE" ? "standard" : undefined;
  if (tier === undefined) return "Room policy unknown";
  const policy = tier === "private" ? "Cloud blocked by room policy" : "Room policy permits cloud";
  try {
    const selectedId = effectiveId(services.sheet().selection(), "capsule");
    const descriptor = services.registry.list().find(provider => provider.id === selectedId);
    const chain = services.registry.resolve("status", tier);
    if (descriptor === undefined || chain.blocked !== undefined || chain.primary !== selectedId
      || descriptor.blockedReason !== undefined) return `${policy} · Selected model unavailable`;
    // Hybrid health does not attest on-device readiness in a private room.
    if (tier === "private" && descriptor.kind !== "firebase-ondevice") return policy;
    if (descriptor.health === "available") return `${policy} · ${descriptor.label} available`;
    const health = descriptor.health === "needs_setup" ? "Needs setup"
      : descriptor.health === "offline" ? "Offline" : "Blocked";
    return `${policy} · ${descriptor.label}: ${health}`;
  } catch { return `${policy} · Models unavailable`; }
}
if (WIRE_REAL) {
  const { createFirebasePorts } = await import("../../src/app/firebase_ports");
  fb = createFirebasePorts();
  const { firebaseFactory } = await import("../../src/ai/firebase");
  const { createHybrid } = await import("../../src/ai/hybrid");
  let factory: ReturnType<typeof firebaseFactory> | null = null;
  hy = {
    create: (app) => {
      factory = firebaseFactory(app as FirebaseApp);
      driftFactory = factory;
      try {
        offModelSheet?.();
        services?.dispose();
        services = createModelServices({
          factory: factory as ModelFactory,
          origin: window.location.origin,
          clock: wallClock,
          channel: modelBus,
        });
        offModelSheet = services.sheet().subscribe(() => { renderSheet(); refreshModelsWall(); refreshLiaison(); });
        renderSheet();
        refreshModelsWall();
        refreshLiaison();
      } catch {
        services = null;
        renderSheet();
        refreshModelsWall();
      }
    },
    initializeDeviceModel: async (onProgress) => {
      if (services !== null) {
        for (;;) {
          const st = await services.registry.initDevice(onProgress);
          if (st.state === "ready") return;
          if (st.state !== "downloading") throw new Error(`device ${st.state}`);
        }
      }
      if (factory === null) throw new Error("hybrid not created");
      const hybrid = createHybrid({
        factory,
        origin: window.location.origin,
        appCheckReady: true,
        config: {},
      });
      await hybrid.initDevice(onProgress);
    },
  };
}

if (fb === null || hy === null) {
  // Placeholder build: boot fails closed on CONFIG_INVALID without calling ports.
  const unavailable = (): never => {
    throw new Error("firebase ports unavailable in placeholder build");
  };
  fb = {
    initializeApp: unavailable,
    setDebugFlag: unavailable,
    newRecaptchaEnterpriseProvider: unavailable,
    newDebugCompatibleProvider: unavailable,
    initializeAppCheck: unavailable,
    getAuth: unavailable,
    signInAnonymously: unavailable,
    onAuthStateChanged: unavailable,
    signInWithGooglePopup: unavailable,
  };
  hy = {
    create: () => undefined,
    initializeDeviceModel: () => Promise.resolve(),
  };
}

const fbPorts: FirebasePorts = fb;
const hyPort: HybridPort = hy;

/* ------------------------------------------------------------------ */
/* U37c agent wall (room link). Runs without Firebase: with a          */
/* placeholder config boot is skipped (B16) and the reviewer is        */
/* rules-only; the wall hosts still render.                            */
/* ------------------------------------------------------------------ */

const EXT_ID_RE = /^chrome-extension:\/\/([a-p]{32})$/;
let extId: string | null = null;
for (const origin of env.extensionOrigins) {
  const match = EXT_ID_RE.exec(origin.trim());
  if (match !== null && match[1] !== undefined) {
    extId = match[1];
    break;
  }
}

if (extId !== null || shareMode || WIRE_REAL) {
  const shareBannerHost = document.createElement("div");
  root.appendChild(shareBannerHost);
  const wallHost = document.createElement("div");
  const chatHost = document.createElement("div");
  root.appendChild(wallHost);
  root.appendChild(chatHost);
  // Share links are read-only: no composer that could post to the room.
  if (shareMode) chatHost.hidden = true;
  const store = createAgentStore({ templates: resolveStarterTemplate });
  const roomFloors = new Map<string, string>();
  roomFloorForModels = room => roomFloors.get(room);
  type SyncFault = { kind: "unknown" } | { kind: "interval"; from: number; to: number };
  interface RecoveryState { startSince: number; faultKeys: Set<string>; sawOverlap: boolean; sawFailure: boolean }
  const helloRooms = new Set<string>();
  const syncedRooms = new Set<string>();
  const roomSyncErrors = new Map<string, RoomSyncErrorCode>();
  let workspaceEpoch: string | undefined;
  const readWorkspaceLink = (): WallPortState | null => {
    let state: WallPortState | null;
    try { state = link.state() ?? null; } catch { state = null; }
    const epoch = state === null ? "unknown" : state.kind === "linked" || state.kind === "resyncing"
      ? `${state.kind}:${state.nonce}` : state.kind;
    if (epoch !== workspaceEpoch) {
      workspaceEpoch = epoch;
      // A prior hello or completed replay cannot certify a new connection.
      helloRooms.clear();
      syncedRooms.clear();
    }
    return state;
  };
  const faults = new Map<string, Map<string, SyncFault>>();
  const recovery = new Map<string, RecoveryState>();
  const noticeHost = document.createElement("div");
  root.appendChild(noticeHost);
  const syncNotice = createSyncNotice(noticeHost);
  const faultKey = (f: SyncFault): string =>
    f.kind === "interval" ? `${String(f.from)}:${String(f.to)}` : "unknown";
  const earliestFaultFrom = (room: string): number | undefined => {
    const set = faults.get(room);
    if (set === undefined || set.size === 0) return undefined;
    let best: number | undefined;
    for (const f of set.values()) {
      // An unknown position requires full history, even alongside known gaps.
      if (f.kind === "unknown") return 0;
      best = best === undefined ? f.from : Math.min(best, f.from);
    }
    return best;
  };
  const isStale = (): boolean => {
    for (const room of helloRooms) if ((faults.get(room)?.size ?? 0) > 0) return true;
    return false;
  };
  const refreshNotice = (): void => {
    const list: { room: string; fromLamport?: number; toLamport?: number }[] = [];
    for (const room of [...faults.keys()].sort()) {
      if (!helloRooms.has(room)) continue;
      const set = faults.get(room);
      if (set === undefined) continue;
      const intervals = [...set.values()].sort((a, b) =>
        (a.kind === "interval" ? a.from : 0) - (b.kind === "interval" ? b.from : 0));
      for (const f of intervals) {
        if (f.kind === "interval") list.push({ room, fromLamport: f.from, toLamport: f.to });
        else list.push({ room });
      }
    }
    syncNotice.update(list);
  };
  const addFault = (room: string, f: SyncFault): void => {
    if (!helloRooms.has(room)) return;
    syncedRooms.delete(room);
    let set = faults.get(room);
    if (set === undefined) {
      set = new Map<string, SyncFault>();
      faults.set(room, set);
    }
    const key = faultKey(f);
    if (set.has(key)) return;
    set.set(key, { ...f });
    refreshNotice();
  };
  const eventLamport = (ev: unknown): number | undefined => {
    if (typeof ev === "object" && ev !== null && !Array.isArray(ev)) {
      const lam = (ev as Record<string, unknown>)["lamport"];
      if (typeof lam === "number" && Number.isSafeInteger(lam) && lam >= 1) return lam;
    }
    return undefined;
  };
  const foldDiagnosticLamport = (room: string): number | undefined => {
    try {
      const res = store.plan(room);
      if (res === undefined) return undefined;
      if (res.errors !== undefined) {
        for (const e of res.errors) if (typeof e.lamport === "number" && Number.isSafeInteger(e.lamport)) return e.lamport;
      }
      const rejected = res.projection.rejected;
      if (Array.isArray(rejected)) {
        for (const r of rejected) {
          if (typeof r.lamport === "number" && Number.isSafeInteger(r.lamport)) return r.lamport;
        }
      }
    } catch {
      return undefined;
    }
    return undefined;
  };
  const foldHasFailure = (room: string): boolean => {
    try {
      const res = store.plan(room);
      if (res !== undefined) {
        if (res.invalidOps > 0) return true;
        if ((res.rejectedOps ?? 0) > 0) return true;
        if ((res.errors?.length ?? 0) > 0) return true;
        if ((res.projection.rejected?.length ?? 0) > 0) return true;
      }
    } catch {
      return false;
    }
    try {
      const display = store.events(room);
      const folded = Plan.foldPlan(display as unknown, resolveStarterTemplate);
      const stats = folded.stats;
      if (stats.invalid > 0 || stats.rejected > 0 || stats.errors.length > 0) return true;
      if (folded.projection.rejected.length > 0) return true;
      return false;
    } catch {
      return false;
    }
  };
  const recoverySince = (): Record<string, number> => {
    const base = store.since();
    const out: Record<string, number> = { ...base };
    for (const room of faults.keys()) {
      const early = earliestFaultFrom(room);
      if (early === undefined) continue;
      out[room] = Math.min(base[room] ?? 0, Math.max(0, early - 1));
    }
    return out;
  };
  let wall: AgentWall | undefined;
  const refreshWall = (): void => {
    refreshLiaison();
    if (isStale()) {
      // M4: retain the review gate while still repainting connection/sync guidance.
      wall?.refreshModels?.();
      return;
    }
    try {
      wall?.refresh();
      refreshLiaison();
    } catch {
      /* wall failures never break room callbacks */
    }
  };
  const templateMemorySections = (templateId: string) => {
    try {
      const sections = getTemplateMemorySections(templateId);
      if (sections === undefined) return undefined;
      return sections.map((s) => ({ id: s.id, label: s.label, required: s.required, max_chars: s.maxChars }));
    } catch {
      return undefined;
    }
  };
  const getSnapshots = (): readonly RoomPlanSnapshot[] => buildPlanSnapshots(store.plans());
  let planWiring: PlanWiring | null = null;
  try {
    planWiring = createPlanWiring({
      clock: wallClock,
      getServices: () => services,
      getDriftFactory: () => driftFactory,
      driftPortFromFactory,
      adaptDriftPort: (port) => port as unknown as import("../../src/planai/types").PlanAiPort,
      getSnapshots,
      getTier: (room) => roomFloors.get(room) === "PREFER_ON_DEVICE" ? "standard" : "private",
      onUpdate: () => refreshWall(),
    });
  } catch {
    planWiring = null;
  }
  const notifyPlan = (): void => {
    try {
      planWiring?.notifyChange();
    } catch {
      /* plan failures never break room callbacks */
    }
  };
  const planVerdicts = (): ReadonlyMap<string, DriftVerdict> => {
    const out = new Map<string, DriftVerdict>();
    try {
      const source = planWiring?.taskVerdicts();
      if (source !== undefined) {
        for (const [key, value] of source) out.set(`plan:${key}`, value);
      }
    } catch {
      /* return best-effort feed */
    }
    return out;
  };
  const planBriefs = (): ReadonlyMap<string, { text: string; source: string }> => {
    const out = new Map<string, { text: string; source: string }>();
    try {
      const source = planWiring?.planBriefs();
      if (source !== undefined) {
        for (const [room, value] of source) out.set(room, { text: value.brief, source: value.source });
      }
    } catch {
      /* return best-effort feed */
    }
    return out;
  };
  /* ---- R87 cloud rooms: mirror (extension -> cloud), reader (cloud -> wall), shares ---- */
  let cloudPort: FirestoreRoomPort | null = null;
  let cloudPortPending = false;
  let mirror: RoomMirror | null = null;
  let reader: RoomReader | null = null;
  let readerStartedFor: string | null = null;
  let shareReaderStarted = false;
  let readerLive = false;
  let cloudRoomCount = 0;
  let helloArrived = false;
  let shareRoomName: string | null = null;
  const activeShares = new Map<string, string>();
  const linkStateKind = (): string | null => {
    try { return link.state()?.kind ?? null; } catch { return null; }
  };
  const extensionConnectedNow = (): boolean => {
    if (shareMode || extId === null || !helloArrived) return false;
    const kind = linkStateKind();
    return kind === "linked" || kind === "resyncing" || kind === null;
  };
  const currentRoomSource = (): RoomSource => {
    // A share link is always a read-only cloud view: never advertise the extension.
    if (shareMode) {
      // Still a share page while connecting or after the owner stopped it: never the welcome card.
      return { kind: "share", room: shareRoomName ?? "" };
    }
    return selectRoomSource({
      shareRoom: null,
      extensionConnected: extensionConnectedNow(),
      readerLive,
      cloudRoomCount,
      user: cloudUser,
      elapsedMs: Date.now() - loadStartedAt,
    });
  };
  // U94 L4: a share the owner stopped or removed keeps the banner area and
  // explains why the page stays empty and read-only.
  let shareStopped = false;
  let shareOnline = navigator.onLine !== false;
  const renderShareBannerNow = (): void => {
    if (!shareMode) return;
    if (shareStopped) {
      shareBannerHost.replaceChildren(renderShareStoppedNotice(document));
      return;
    }
    if (shareRoomName === null) return;
    // The panel keeps the banner structure; only the wording follows connectivity.
    const banner = renderShareBanner(document, shareRoomName);
    banner.textContent = shareBannerText(shareRoomName, shareOnline);
    shareBannerHost.replaceChildren(banner);
  };
  // D-20: a tab that lost the network keeps the last update and says so.
  const onShareConnectivity = (): void => {
    shareOnline = navigator.onLine !== false;
    renderShareBannerNow();
  };
  if (shareMode) {
    window.addEventListener("online", onShareConnectivity);
    window.addEventListener("offline", onShareConnectivity);
  }
  const stopReader = (): void => {
    if (reader !== null && (readerStartedFor !== null || shareReaderStarted)) {
      try { reader.stop(); } catch { /* reader teardown is best-effort */ }
    }
    readerStartedFor = null;
    shareReaderStarted = false;
    readerLive = false;
  };
  const ensureReader = (): RoomReader | null => {
    if (reader !== null) return reader;
    if (cloudPort === null) return null;
    reader = createRoomReader({
      port: cloudPort,
      sink: {
        onRooms: (rooms) => {
          for (const r of rooms) {
            helloRooms.add(r.room);
            roomFloors.set(r.room, r.floor);
          }
          cloudRoomCount = rooms.length;
          if (shareMode && rooms[0] !== undefined) {
            shareRoomName = rooms[0].room;
            renderShareBannerNow();
          }
          renderSheet();
          refreshWall();
        },
        onEvent: (room, event) => {
          ingestRoomEvent(room, "PREFER_ON_DEVICE", event, "cloud");
        },
        onState: (state) => {
          readerLive = state.kind === "live";
          if (state.kind === "live") cloudRoomCount = state.rooms.length;
          if (shareMode && state.kind === "error" && isShareStoppedCode(state.code)) {
            shareStopped = true;
            renderShareBannerNow();
          }
          if (shareMode && state.kind === "live" && shareStopped) {
            shareStopped = false;
            renderShareBannerNow();
          }
          refreshWall();
        },
      },
    });
    return reader;
  };
  const maybeStartReader = (): void => {
    if (!WIRE_REAL || cloudPort === null) return;
    if (shareMode) {
      // Share reads need a signed-in (anonymous is enough) user: the rules deny reads before auth.
      if (cloudUser === null) return;
      if (!shareReaderStarted && shareParam !== null) {
        const r = ensureReader();
        if (r !== null) { shareReaderStarted = true; r.startShare(shareParam); }
      }
      return;
    }
    if (extensionConnectedNow() || helloArrived) { stopReader(); return; }
    if (cloudUser === null) return;
    if (!shouldStartReader({
      wireReal: WIRE_REAL,
      hasUser: true,
      shareMode,
      extensionConnected: false,
      helloArrived,
      linkUnreachable: linkStateKind() === "unreachable",
      elapsedMs: Date.now() - loadStartedAt,
    })) return;
    if (readerStartedFor === cloudUser.uid) return;
    const r = ensureReader();
    if (r === null) return;
    readerStartedFor = cloudUser.uid;
    r.startWorkspace(cloudUser.uid);
  };
  const restoreShares = (rooms: Iterable<string>): void => {
    const storage = safeShareStorage();
    for (const room of rooms) {
      if (activeShares.has(room)) continue;
      const id = loadShareId(storage, room);
      if (id !== null) {
        activeShares.set(room, id);
        mirror?.setShare(room, id);
      }
    }
  };
  /* Share panel: anchored into the sidebar rail (rebuilt on every wall render). */
  const shareHost = document.createElement("div");
  shareHost.className = "share-panel-host";
  let sharePanelKey = "";
  let shareBusy = false;
  let shareError: string | null = null;
  const selectedShareRoom = (): string | null => {
    const fromWall = activeModelRoom !== undefined && helloRooms.has(activeModelRoom) ? activeModelRoom : undefined;
    return fromWall ?? wall?.selection?.()?.room ?? [...helloRooms][0] ?? null;
  };
  const updateSharePanel = (): void => {
    const room = shareMode ? null : selectedShareRoom();
    // Private rooms (ONLY_ON_DEVICE) never leave the device, so they cannot be shared.
    const show = !shareMode && WIRE_REAL && extensionConnectedNow() && room !== null
      && roomFloors.get(room) === "PREFER_ON_DEVICE";
    const shareId = room !== null ? activeShares.get(room) ?? null : null;
    const shareUrl = shareId !== null ? `${window.location.origin}/?share=${shareId}` : null;
    const key = JSON.stringify([show, room, shareUrl, shareBusy, shareError]);
    if (key === sharePanelKey) return;
    sharePanelKey = key;
    if (!show || room === null) { shareHost.replaceChildren(); return; }
    const forRoom = room;
    shareHost.replaceChildren(renderSharePanel(document, {
      room: forRoom,
      shareUrl,
      busy: shareBusy,
      error: shareError,
      onPublish: () => {
        if (mirror === null) { shareError = "Sign in first so the room can be published."; sharePanelKey = ""; updateSharePanel(); return; }
        shareBusy = true; shareError = null; sharePanelKey = ""; updateSharePanel();
        try {
          const id = generateShareId();
          activeShares.set(forRoom, id);
          saveShareId(safeShareStorage(), forRoom, id);
          mirror.setShare(forRoom, id);
        } catch { shareError = "Could not create the share link."; }
        shareBusy = false; sharePanelKey = ""; updateSharePanel();
      },
      onRevoke: () => {
        activeShares.delete(forRoom);
        saveShareId(safeShareStorage(), forRoom, null);
        mirror?.setShare(forRoom, null);
        shareError = null; sharePanelKey = ""; updateSharePanel();
      },
      onCopy: (url) => {
        try { void window.navigator.clipboard?.writeText(url).catch(() => undefined); } catch { /* clipboard is best-effort */ }
      },
    }));
  };
  const ensureSharePanelAnchored = (): void => {
    const rail = root.querySelector(".rail");
    if (rail !== null && shareHost.parentNode !== rail) rail.appendChild(shareHost);
    updateSharePanel();
  };
  new MutationObserver(ensureSharePanelAnchored).observe(root, { childList: true, subtree: true });
  onCloudAuth = (info: BootAuthInfo): void => {
    const prevUid = cloudUser?.uid ?? null;
    cloudUser = info.uid !== null && info.uid !== "" ? { uid: info.uid, isAnonymous: info.isAnonymous } : null;
    signedInWithGoogle = cloudUser !== null && !cloudUser.isAnonymous;
    renderGoogleBtn();
    if (!WIRE_REAL) return;
    if (cloudPort === null && !cloudPortPending && info.app !== null && info.app !== undefined) {
      cloudPortPending = true;
      const app = info.app;
      void (async (): Promise<void> => {
        try {
          const { createFirestoreRoomPort, emulatorFromEnv } = await import("../../src/cloud/firestore_port");
          const emulator = emulatorFromEnv({
            VITE_FIRESTORE_EMULATOR: import.meta.env.VITE_FIRESTORE_EMULATOR as string | undefined,
          });
          cloudPort = createFirestoreRoomPort(app, emulator !== undefined ? { emulator } : {});
          mirror = createRoomMirror({
            port: cloudPort,
            clock: {
              now: () => wallClock.now(),
              setTimeout: (fn, ms) => wallClock.setTimeout(fn, ms),
              clearTimeout: (id) => { wallClock.clearTimeout(id as number); },
            },
          });
          mirror.setUid(cloudUser?.uid ?? null);
          restoreShares(helloRooms);
          for (const [room, id] of activeShares) mirror.setShare(room, id);
        } catch { cloudPort = null; mirror = null; }
        cloudPortPending = false;
        maybeStartReader();
        refreshWall();
        updateSharePanel();
      })();
      return;
    }
    mirror?.setUid(cloudUser?.uid ?? null);
    // After Google sign-in the reader restarts under the new uid.
    if (!shareMode && readerStartedFor !== null && prevUid !== (cloudUser?.uid ?? null)) stopReader();
    maybeStartReader();
    refreshWall();
    updateSharePanel();
  };
  /* The one ingestion path: extension frames and cloud events both land here. */
  const ingestRoomEvent = createRoomIngestion({
    ingestChecked: (event) => store.ingestChecked(event),
    isRoomKnown: (room) => helloRooms.has(room),
    onAccepted: (room, floor, event, origin) => {
      if (origin === "extension" && mirror !== null) {
        try { mirror.push(event as RoomEvent, floor as RoomFloor); } catch { /* mirror never breaks ingestion */ }
      }
      if (foldHasFailure(room)) {
        const lam = foldDiagnosticLamport(room) ?? eventLamport(event);
        addFault(room, lam !== undefined ? { kind: "interval", from: lam, to: lam } : { kind: "unknown" });
        const rec = recovery.get(room);
        if (rec !== undefined) rec.sawFailure = true;
      }
    },
    onInvalid: (room, _floor, event) => {
      const lam = eventLamport(event);
      addFault(room, lam !== undefined ? { kind: "interval", from: lam, to: lam } : { kind: "unknown" });
      const rec = recovery.get(room);
      if (rec !== undefined) rec.sawFailure = true;
    },
    onAfter: () => { notifyPlan(); refreshWall(); },
  });
  const realLink = extId !== null && !shareMode ? createAgentLink({
    extId,
    connect: (id) => {
      const port = (globalThis as unknown as { chrome: { runtime: { connect(c: string): RuntimePort } } }).chrome.runtime.connect(id);
      bindBusTo(attachModelChannel(port));
      return port;
    },
    clock: wallClock,
    since: () => recoverySince(),
    onRoomEvent: (frame) => {
      roomFloors.set(frame.room, frame.floor);
      renderSheet();
      refreshModelsWall();
      refreshLiaison();
      if (!helloRooms.has(frame.room)) return;
      ingestRoomEvent(frame.room, frame.floor, frame.event, "extension");
    },
    onRoomGap: (frame: RoomGapFrame) => {
      const room = frame.room;
      if (!helloRooms.has(room)) return;
      const rec = recovery.get(room);
      if (rec !== undefined) {
        const set = faults.get(room);
        if (set !== undefined) {
          for (const f of set.values()) {
            if (f.kind === "interval"
              && frame.from_lamport <= f.to && frame.to_lamport >= f.from) {
              rec.sawOverlap = true;
              break;
            }
          }
        }
      }
      addFault(room, { kind: "interval", from: frame.from_lamport, to: frame.to_lamport });
      notifyPlan();
      refreshWall();
    },
    onRoomSyncError: ({ room, code }) => {
      if (roomSyncErrors.get(room) === code) return;
      roomSyncErrors.set(room, code);
      syncedRooms.delete(room);
      refreshWall();
    },
    onRoomSyncRecovered: room => { roomSyncErrors.delete(room); },
    onRoomSynced: (frame: RoomSyncedFrame) => {
      const state = readWorkspaceLink();
      if (frame.more || state?.kind !== "linked" || !helloRooms.has(frame.room)) return;
      const room = frame.room;
      try {
        const rec = recovery.get(room);
        if (rec === undefined) return;
        recovery.delete(room);
        const early = earliestFaultFrom(room);
        if (early === undefined) return;
        if (early === 0 ? rec.startSince !== 0 : rec.startSince >= early) return;
        if (rec.sawOverlap || rec.sawFailure) return;
        if (foldHasFailure(room)) return;
        const set = faults.get(room);
        if (set === undefined) return;
        if (set.size !== rec.faultKeys.size) return;
        for (const [key, fault] of set) {
          if (!rec.faultKeys.has(key)) return;
          if (fault.kind === "interval" && frame.upto < fault.to) return;
        }
        faults.delete(room);
        refreshNotice();
        notifyPlan();
      } finally {
        // Ordinary terminal replay is completion too; recovery faults are optional.
        if (!roomSyncErrors.has(room) && (faults.get(room)?.size ?? 0) === 0) syncedRooms.add(room);
        refreshWall();
      }
    },
    onRoomHello: (frame) => {
      // The extension wins over the cloud reader whenever it connects.
      helloArrived = true;
      stopReader();
      readWorkspaceLink();
      helloRooms.clear();
      syncedRooms.clear();
      recovery.clear();
      for (const room of frame.rooms) helloRooms.add(room.room);
      roomFloors.clear();
      for (const room of frame.rooms) roomFloors.set(room.room, room.floor);
      renderSheet();
      refreshModelsWall();
      refreshLiaison();
      for (const room of [...faults.keys()]) {
        if (!helloRooms.has(room)) continue;
        const early = earliestFaultFrom(room);
        if (early === undefined) continue;
        const set = faults.get(room);
        if (set === undefined) continue;
        recovery.set(room, {
          startSince: Math.max(0, early - 1),
          faultKeys: new Set(set.keys()),
          sawOverlap: false,
          sawFailure: false,
        });
      }
      refreshNotice();
      notifyPlan();
      refreshWall();
      restoreShares(helloRooms);
      updateSharePanel();
    },
  }) : null;
  /* Without the extension (cloud or share mode) posting is read-only and fails closed. */
  const link: import("../../src/app/agent_link").AgentLink = realLink ?? {
    start: () => undefined,
    stop: () => undefined,
    state: () => ({ kind: "unreachable", reason: "NOT_LISTED" }),
    hasUnverifiedReplay: () => false,
    post: () => Promise.resolve({ ok: false, code: "read_only" }),
  };
  const reviewer = WIRE_REAL
    ? createDriftReviewer({
        port: ((mode: import("../../src/ai/types").ModeName) => {
          if (services !== null) return services.driftPortFor(mode);
          if (driftFactory === null) throw new Error("drift factory unavailable");
          return driftPortFromFactory(driftFactory, mode);
        }) as unknown as import("../../src/app/agent_drift").DriftReviewerOptions["port"],
      } as unknown as import("../../src/app/agent_drift").DriftReviewerOptions)
    : createDriftReviewer({});
  const modelStatus = (): import("../../src/views/types").WallVM["model"] | undefined => {
    if (!WIRE_REAL) return undefined;
    if (deviceModelState === "initialized") return { state: "ready", label: "Gemini Nano: ready" };
    if (deviceModelState === "failed") return { state: "unavailable", label: "Gemini Nano: not available on this device — enable the on-device model flags in Chrome. Rules is the active reviewer." };
    return undefined;
  };
  wall = startAgentWall({
    modelStatus, wallHost, chatHost, link, store, reviewer, clock: wallClock,
    roomSource: () => currentRoomSource(),
    workspaceStatus: () => {
      const state = readWorkspaceLink();
      return { link: state, rooms: [...helloRooms], synced: [...syncedRooms], roomErrors: Object.fromEntries(roomSyncErrors) };
    },
    userAgent: "wall-user", planVerdicts, planBriefs, templateMemorySections,
    modelAvailability: room => {
      activeModelRoom = room;
      renderSheet();
      return modelAvailability(room);
    },
    onOpenModels: trigger => {
      services?.sheet().onOpen();
      sheet.open(trigger);
      renderSheet();
    },
  });
  refreshModelsWall = () => wall?.refreshModels?.();
  // Each mounted panel belongs to one task, executor, host floor and model
  // selection. Replacing it aborts pending work and discards stale output.
  let liaisonPanel: LiaisonPanelHandle | undefined;
  let liaisonHost: HTMLElement | undefined;
  let liaisonTrigger: HTMLButtonElement | undefined;
  let liaisonKey = "";
  let pageClosed = false;
  const clearLiaison = (): void => {
    liaisonPanel?.destroy();
    liaisonPanel = undefined;
    liaisonHost?.remove();
    liaisonTrigger?.remove();
    liaisonHost = undefined;
    liaisonTrigger = undefined;
    liaisonKey = "";
  };
  const getLiaisonContext = (): LiaisonInput => {
    const selected = wall?.selection?.();
    const handle = wall?.chat?.();
    if (selected == null || handle == null) throw new Error("No selected task composer");
    const projection = store.plan(selected.room)?.projection;
    const task = projection?.tasks.find(t => t.id === selected.taskId);
    if (task === undefined) throw new Error("Selected task unavailable");
    const floor = roomFloors.get(selected.room);
    // An absent/unknown host floor remains invalid; the controller blocks it
    // before persistence or inference rather than assuming a privacy tier.
    const tier = floor === "ONLY_ON_DEVICE" ? "private"
      : floor === "PREFER_ON_DEVICE" ? "standard" : undefined;
    return {
      room: selected.room, task_id: selected.taskId,
      human: { id: `human:${selected.room}:${selected.taskId}`, text: handle.getDraft() },
      tier: tier as LiaisonInput["tier"],
      rules: task.accept, projection,
      history: store.events(selected.room)
        .filter(e => e.agent === selected.assignee || e.to === selected.assignee)
        .slice(-20).map(e => ({ id: e.id, text: e.text })),
      cursor: store.since()[selected.room] ?? 0,
    };
  };
  const liaisonRegistry: LiaisonProviderPort = {
    select: selection => (services?.registry as unknown as LiaisonProviderPort | undefined)?.select(selection),
    resolve: (task, tier) => (services?.registry as unknown as LiaisonProviderPort | undefined)?.resolve(task, tier)
      ?? { primary: "firebase-hybrid", hop: null, blocked: undefined },
    generate: async request => {
      if (services === null) return { ok: false, code: "NEEDS_SETUP", providerId: "firebase-hybrid", fallback: false };
      services.refreshFlags();
      return (services.registry as unknown as LiaisonProviderPort).generate(request);
    },
  };
  refreshLiaison = (): void => {
    if (pageClosed || shareMode) return;
    const selected = wall?.selection?.();
    if (selected == null || wall?.chat?.() == null) { clearLiaison(); return; }
    const key = JSON.stringify([selected, roomFloors.get(selected.room), services?.sheet().selection()]);
    if (key !== liaisonKey) {
      clearLiaison();
      liaisonKey = key;
      const controller = createLiaisonController({ registry: liaisonRegistry });
      controller.setContext(getLiaisonContext());
      liaisonTrigger = document.createElement("button");
      liaisonTrigger.type = "button";
      liaisonTrigger.textContent = "Liaison";
      liaisonHost = document.createElement("div");
      const host = liaisonHost;
      liaisonTrigger.addEventListener("click", () => {
        host.hidden = !host.hidden;
        liaisonTrigger?.setAttribute("aria-expanded", String(!host.hidden));
        liaisonPanel?.refresh();
      });
      liaisonTrigger.setAttribute("aria-expanded", "true");
      chatHost.append(liaisonTrigger, host);
      liaisonPanel = mountLiaisonPanel(host, {
        controller, getContext: getLiaisonContext,
        getChatHandle: context => {
          const current = wall?.selection?.();
          return current?.room === context.room && current.taskId === context.task_id
            ? wall?.chat?.() ?? undefined : undefined;
        },
        // Explicit human action activates the existing delivery control; the
        // wall retains recipient validation, deduplication and receipts.
        onSend: context => {
          const current = wall?.selection?.();
          if (current?.room !== context.room || current.taskId !== context.task_id) return;
          chatHost.querySelector<HTMLButtonElement>(".chat-send")?.click();
        },
        onPlan: () => wallHost.querySelector<HTMLButtonElement>('[data-nav="wall"]')?.click(),
        onMemory: () => wallHost.querySelector<HTMLButtonElement>('[data-nav="memory"]')?.click(),
        trigger: liaisonTrigger,
      });
    } else {
      liaisonPanel?.refresh();
    }
  };
  const offLiaisonSelection = wall.onSelection?.(() => { refreshLiaison(); updateSharePanel(); }) ?? (() => undefined);
  refreshLiaison();
  let cloudTimer: number | undefined;
  let cloudPoll: number | undefined;
  const teardown = (): void => {
    if (pageClosed) return;
    pageClosed = true;
    window.removeEventListener("online", onShareConnectivity);
    window.removeEventListener("offline", onShareConnectivity);
    if (cloudTimer !== undefined) wallClock.clearTimeout(cloudTimer);
    if (cloudPoll !== undefined) wallClock.clearInterval(cloudPoll);
    stopReader();
    try { mirror?.dispose(); } catch { /* mirror teardown is best-effort */ }
    offLiaisonSelection();
    clearLiaison();
    refreshLiaison = () => undefined;
    refreshModelsWall = () => undefined;
    offModelSheet?.();
    sheet.dispose?.();
    modelAnnouncementsClosed = true;
    modelAnnouncements.clear();
    try { wall?.destroy(); } finally { link.stop(); }
    window.removeEventListener("pagehide", teardown);
  };
  window.addEventListener("pagehide", teardown);
  // The first render has already built the rail; anchor the boot controls.
  // Later re-renders are covered by the MutationObserver above.
  ensureBootControls();
  link.start();
  ensureSharePanelAnchored();
  // Cloud fallback: no hello within HELLO_TIMEOUT_MS, or the link turns
  // unreachable, starts the reader (once boot has supplied app + user).
  cloudTimer = wallClock.setTimeout(() => { maybeStartReader(); refreshWall(); }, HELLO_TIMEOUT_MS);
  cloudPoll = wallClock.setInterval(() => { maybeStartReader(); }, 1000);
}

/* ------------------------------------------------------------------ */
/* U52 Models sheet (W2-R): snapshot from the registry, intents through */
/* the services feed; host presence follows model_hello on the port.    */
/* ------------------------------------------------------------------ */

let hostPresent = false;
const sheetMount = document.createElement("div");
root.appendChild(sheetMount);
// Keep the live region outside the sheet so outcomes remain audible after it closes.
const modelStatus = document.createElement("div");
modelStatus.className = "model-announcer visually-hidden";
modelStatus.setAttribute("role", "status");
modelStatus.setAttribute("aria-live", "polite");
modelStatus.setAttribute("aria-atomic", "true");
root.appendChild(modelStatus);
let modelAnnouncementsClosed = false;
let modelAnnouncementScheduled = false;
let modelAnnouncementCount = 0;
const modelAnnouncements = new Set<string>();
const modelAnnouncer: Announcer = {
  say(_key, text): void {
    if (modelAnnouncementsClosed || text === "") return;
    modelAnnouncements.add(text);
    if (modelAnnouncementScheduled) return;
    modelAnnouncementScheduled = true;
    // Populate only after mounting, batching related outcomes into one polite update.
    queueMicrotask(() => {
      modelAnnouncementScheduled = false;
      if (modelAnnouncementsClosed || !modelStatus.isConnected) {
        modelAnnouncements.clear();
        return;
      }
      const message = [...modelAnnouncements].join("; ");
      modelAnnouncements.clear();
      if (modelStatus.textContent === message) return;
      modelStatus.textContent = message;
      modelAnnouncementCount += 1;
    });
  },
  flushedCount: (): number => modelAnnouncementCount,
};

const roomPolicyNotice = document.createElement("p");
roomPolicyNotice.className = "model-room-policy";
roomPolicyNotice.id = "model-room-policy";
roomPolicyNotice.setAttribute("role", "status");

function renderSheet(): void {
  if (!sheetReady) return;
  const unavailableProviders: ProviderDescriptor[] = FIREBASE_IDS.map(id => ({
    id, kind: id, label: id, health: "needs_setup",
  }));
  sheet.render({
    providers: services !== null ? services.registry.list() : unavailableProviders,
    selection: services !== null ? services.sheet().selection() : {},
    device: services !== null ? services.sheet().device() : { state: "not_initialised" },
    hostPresent,
  });
  roomPolicyNotice.textContent = modelAvailability();
  const dialog = sheetMount.querySelector<HTMLElement>("#model-sheet");
  dialog?.setAttribute("aria-describedby", roomPolicyNotice.id);
  if (roomPolicyNotice.parentElement !== dialog) dialog?.querySelector(".model-sheet-head")?.after(roomPolicyNotice);
}

const sheet = createModelSheet({
  doc: document,
  mount: sheetMount,
  announcer: modelAnnouncer,
  onIntent(i: ModelSheetIntent): void {
    if (services === null) return;
    if (i.t === "select") {
      const cur = services.sheet().selection();
      const next: ModelSelection = i.scope === "all"
        ? { ...cur, all: i.id }
        : { ...cur, groups: { ...(cur.groups ?? {}), [i.scope]: i.id } };
      services.sheet().select(next);
      renderSheet();
    } else if (i.t === "reset") {
      services.sheet().reset();
      renderSheet();
    } else {
      void services.registry.refresh().then(() => { renderSheet(); refreshModelsWall(); });
      renderSheet();
    }
  },
});

modelBus.onFrame((f: unknown) => {
  if (typeof f !== "object" || f === null) return;
  const rec = f as Record<string, unknown>;
  const t = rec["t"];
  // Only an unsolicited hello announces the host; rid'd hellos are list
  // replies owned by the transport (refreshing on them would loop forever).
  if (t === "model_hello" && Array.isArray(rec["endpoints"])) {
    hostPresent = true;
    if (rec["rid"] === undefined) {
      void services?.registry.refresh().then(() => { renderSheet(); refreshModelsWall(); });
      renderSheet();
    }
  } else if (t === "model_nack" && rec["code"] === "host_absent") {
    hostPresent = false;
    renderSheet();
  }
});
modelBus.onReset(() => {
  hostPresent = false;
  renderSheet();
});

sheetReady = true;
renderSheet();

if (!isPlaceholderConfig(env.firebaseConfig)) {
  void boot(env, fbPorts, hyPort, (s: HostState) => {
    deviceModelState = "deviceModel" in s ? s.deviceModel : undefined;
    hostKindNow = s.kind;
    renderGoogleBtn();
    renderDeviceStatus();
    renderHostState(stateRoot, s);
  }, { onAuth: (info) => { onCloudAuth(info); } });
}
