import { beforeEach, describe, expect, it, vi } from "vitest";

const fake = vi.hoisted(() => {
  type Data = Record<string, unknown>;
  interface DocRef { kind: "doc"; path: string }
  interface CollectionRef { kind: "collection"; path: string }
  interface QueryRef { kind: "query"; path: string; order: string[] }
  interface Listener {
    kind: "ordered" | "docs";
    path: string;
    order: string[];
    next: (snapshot: { docs: Array<{ id: string; data: () => Data }> }) => void;
    error: (error: unknown) => void;
    active: boolean;
  }

  const state = {
    app: undefined as unknown,
    db: { name: "fake-firestore" },
    emulator: undefined as { host: string; port: number } | undefined,
    batches: [] as Array<Array<{ path: string; data: Data; options: unknown[] }>>,
    committed: [] as Array<{ path: string; data: Data }>,
    commits: 0,
    listeners: [] as Listener[],
    documents: new Map<string, Data>(),
  };

  function assertDb(db: unknown): void {
    if (db !== state.db) throw new Error("unexpected Firestore instance");
  }

  function getFirestore(app: unknown): unknown {
    state.app = app;
    return state.db;
  }

  function connectFirestoreEmulator(db: unknown, host: string, port: number): void {
    assertDb(db);
    state.emulator = { host, port };
  }

  function doc(db: unknown, path: string): DocRef {
    assertDb(db);
    return { kind: "doc", path };
  }

  function collection(db: unknown, path: string): CollectionRef {
    assertDb(db);
    return { kind: "collection", path };
  }

  function orderBy(field: string): { type: "orderBy"; field: string } {
    return { type: "orderBy", field };
  }

  function query(target: CollectionRef, ...constraints: Array<{ type: string; field: string }>): QueryRef {
    const order: string[] = [];
    for (const constraint of constraints) {
      if (constraint.type === "orderBy") order.push(constraint.field);
    }
    return { kind: "query", path: target.path, order };
  }

  function writeBatch(db: unknown) {
    assertDb(db);
    const writes: Array<{ path: string; data: Data; options: unknown[] }> = [];
    state.batches.push(writes);
    return {
      set(ref: DocRef, data: Data, ...options: unknown[]): void {
        writes.push({ path: ref.path, data, options });
      },
      async commit(): Promise<void> {
        for (const write of writes) {
          state.committed.push({ path: write.path, data: write.data });
          state.documents.set(write.path, write.data);
        }
        state.commits += 1;
      },
    };
  }

  function onSnapshot(
    target: CollectionRef | QueryRef,
    next: (snapshot: { docs: Array<{ id: string; data: () => Data }> }) => void,
    error?: (err: unknown) => void,
  ): () => void {
    const listener: Listener = {
      kind: target.kind === "query" ? "ordered" : "docs",
      path: target.path,
      order: target.kind === "query" ? [...target.order] : [],
      next,
      error: error ?? ((): void => {}),
      active: true,
    };
    state.listeners.push(listener);
    return () => { listener.active = false; };
  }

  async function getDoc(ref: DocRef) {
    const data = state.documents.get(ref.path);
    return { exists: () => data !== undefined, data: () => data };
  }

  function emit(index: number, docs: Data[]): void {
    const listener = state.listeners[index];
    if (listener === undefined || !listener.active) return;
    listener.next({ docs: docs.map((data, position) => ({ id: `doc-${position}`, data: () => data })) });
  }

  function fail(index: number, error: unknown): void {
    const listener = state.listeners[index];
    if (listener === undefined || !listener.active) return;
    listener.error(error);
  }

  function reset(): void {
    state.app = undefined;
    state.emulator = undefined;
    state.batches.length = 0;
    state.committed.length = 0;
    state.commits = 0;
    state.listeners.length = 0;
    state.documents.clear();
  }

  return {
    state,
    getFirestore,
    connectFirestoreEmulator,
    doc,
    collection,
    orderBy,
    query,
    writeBatch,
    onSnapshot,
    getDoc,
    emit,
    fail,
    reset,
  };
});

vi.mock("firebase/firestore", () => ({
  getFirestore: fake.getFirestore,
  connectFirestoreEmulator: fake.connectFirestoreEmulator,
  doc: fake.doc,
  collection: fake.collection,
  orderBy: fake.orderBy,
  query: fake.query,
  writeBatch: fake.writeBatch,
  onSnapshot: fake.onSnapshot,
  getDoc: fake.getDoc,
}));

import { createFirestoreRoomPort, emulatorFromEnv } from "../../../../src/cloud/firestore_port";

const APP = { name: "tasklight-app" };

describe("createFirestoreRoomPort", () => {
  beforeEach(() => { fake.reset(); });

  it("builds the port from the app without touching the emulator", () => {
    createFirestoreRoomPort(APP);
    expect(fake.state.app).toBe(APP);
    expect(fake.state.emulator).toBeUndefined();
  });

  it("connects the emulator when one is configured", () => {
    createFirestoreRoomPort(APP, { emulator: { host: "127.0.0.1", port: 8080 } });
    expect(fake.state.emulator).toEqual({ host: "127.0.0.1", port: 8080 });
  });

  it("splits writes at the batch maximum and commits every batch", async () => {
    await createFirestoreRoomPort(APP).commit(
      Array.from({ length: 250 }, (_, index) => ({
        path: `workspaces/u1/rooms/r1/events/e-${index}`,
        data: { lamport: index },
      })),
    );

    expect(fake.state.commits).toBe(3);
    expect(fake.state.batches.map((batch) => batch.length)).toEqual([100, 100, 50]);
    expect(fake.state.committed).toHaveLength(250);
    expect(fake.state.committed[0]?.data).toEqual({ lamport: 0 });
    expect(fake.state.committed[249]?.path).toBe("workspaces/u1/rooms/r1/events/e-249");
  });

  it("keeps an exact multiple of the batch maximum in a single batch", async () => {
    await createFirestoreRoomPort(APP).commit(
      Array.from({ length: 100 }, (_, index) => ({ path: `workspaces/u1/rooms/r1/events/e-${index}`, data: { index } })),
    );

    expect(fake.state.commits).toBe(1);
    expect(fake.state.batches).toHaveLength(1);
  });

  it("does not open a batch for an empty commit", async () => {
    await createFirestoreRoomPort(APP).commit([]);
    expect(fake.state.commits).toBe(0);
    expect(fake.state.batches).toHaveLength(0);
  });

  it("writes whole documents with set and no merge option", async () => {
    await createFirestoreRoomPort(APP).commit([
      { path: "shares/abc/events/e-1", data: { id: "e-1", lamport: 7 } },
    ]);

    const write = fake.state.batches[0]?.[0];
    expect(write?.path).toBe("shares/abc/events/e-1");
    expect(write?.data).toEqual({ id: "e-1", lamport: 7 });
    expect(write?.options).toEqual([]);
  });

  it("listens on a lamport-ordered query and maps snapshots to plain data", () => {
    const seen: Array<Record<string, unknown>[]> = [];
    const unsubscribe = createFirestoreRoomPort(APP).listenOrdered(
      "workspaces/u1/rooms/r1/events",
      (docs) => { seen.push(docs); },
      () => {},
    );

    const listener = fake.state.listeners[0];
    expect(listener?.kind).toBe("ordered");
    expect(listener?.path).toBe("workspaces/u1/rooms/r1/events");
    expect(listener?.order).toEqual(["lamport"]);

    fake.emit(0, [{ id: "e-1", lamport: 1 }, { id: "e-2", lamport: 2 }]);
    expect(seen).toEqual([[{ id: "e-1", lamport: 1 }, { id: "e-2", lamport: 2 }]]);

    unsubscribe();
    fake.emit(0, [{ id: "e-3", lamport: 3 }]);
    expect(seen).toHaveLength(1);
  });

  it("listens on an unordered collection for room documents", () => {
    const seen: Array<Record<string, unknown>[]> = [];
    createFirestoreRoomPort(APP).listenDocs(
      "workspaces/u1/rooms",
      (docs) => { seen.push(docs); },
      () => {},
    );

    expect(fake.state.listeners[0]?.kind).toBe("docs");
    expect(fake.state.listeners[0]?.order).toEqual([]);
    fake.emit(0, [{ room: "r1", last_lamport: 4 }]);
    expect(seen).toEqual([[{ room: "r1", last_lamport: 4 }]]);
  });

  it("passes the listener error code through and falls back to unknown", () => {
    const codes: string[] = [];
    createFirestoreRoomPort(APP).listenOrdered(
      "workspaces/u1/rooms/r1/events",
      () => {},
      (code) => { codes.push(code); },
    );

    fake.fail(0, { code: "permission-denied" });
    fake.fail(0, { code: "unavailable" });
    fake.fail(0, new Error("offline"));
    fake.fail(0, {});
    expect(codes).toEqual(["permission-denied", "unavailable", "unknown", "unknown"]);
  });

  it("reads one document and returns null when it is absent", async () => {
    const port = createFirestoreRoomPort(APP);
    fake.state.documents.set("workspaces/u1/rooms/r1", { room: "r1", last_lamport: 4 });

    await expect(port.getDoc("workspaces/u1/rooms/r1")).resolves.toEqual({ room: "r1", last_lamport: 4 });
    await expect(port.getDoc("workspaces/u1/rooms/r2")).resolves.toBeNull();
  });
});

describe("emulatorFromEnv", () => {
  it("parses a loopback host and port", () => {
    expect(emulatorFromEnv({ VITE_FIRESTORE_EMULATOR: "127.0.0.1:8080" })).toEqual({ host: "127.0.0.1", port: 8080 });
    expect(emulatorFromEnv({ VITE_FIRESTORE_EMULATOR: "localhost:9090" })).toEqual({ host: "localhost", port: 9090 });
    expect(emulatorFromEnv({ VITE_FIRESTORE_EMULATOR: " 127.0.0.1:8081 " })).toEqual({ host: "127.0.0.1", port: 8081 });
  });

  it("rejects hosts that are not loopback", () => {
    expect(emulatorFromEnv({ VITE_FIRESTORE_EMULATOR: "10.0.0.7:8080" })).toBeUndefined();
    expect(emulatorFromEnv({ VITE_FIRESTORE_EMULATOR: "0.0.0.0:8080" })).toBeUndefined();
    expect(emulatorFromEnv({ VITE_FIRESTORE_EMULATOR: "192.168.1.10:8080" })).toBeUndefined();
  });

  it("rejects values that are not host:port", () => {
    expect(emulatorFromEnv({ VITE_FIRESTORE_EMULATOR: "127.0.0.1" })).toBeUndefined();
    expect(emulatorFromEnv({ VITE_FIRESTORE_EMULATOR: "127.0.0.1:" })).toBeUndefined();
    expect(emulatorFromEnv({ VITE_FIRESTORE_EMULATOR: "127.0.0.1:http" })).toBeUndefined();
    expect(emulatorFromEnv({ VITE_FIRESTORE_EMULATOR: "127.0.0.1:0" })).toBeUndefined();
    expect(emulatorFromEnv({ VITE_FIRESTORE_EMULATOR: "127.0.0.1:70000" })).toBeUndefined();
  });

  it("returns undefined when the variable is missing or blank", () => {
    expect(emulatorFromEnv({})).toBeUndefined();
    expect(emulatorFromEnv({ VITE_FIRESTORE_EMULATOR: undefined })).toBeUndefined();
    expect(emulatorFromEnv({ VITE_FIRESTORE_EMULATOR: "   " })).toBeUndefined();
  });
});
