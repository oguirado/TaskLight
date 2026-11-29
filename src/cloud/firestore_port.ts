/**
 * Firestore adapter for the cloud rooms contract (R87). Sole importer of firebase/firestore.
 *
 * The port stays thin on purpose: it turns contract paths into document references, splits a
 * commit so no batch exceeds CLOUD_LIMITS.batchMax, and hands callers plain data objects so
 * nothing above this file sees an SDK snapshot type.
 */
import {
  collection,
  connectFirestoreEmulator,
  doc,
  getDoc as readDoc,
  getFirestore,
  onSnapshot,
  orderBy,
  query,
  writeBatch,
} from "firebase/firestore";
import type { FirestoreRoomPort, Unsubscribe } from "./types";
import { CLOUD_LIMITS } from "./types";

type RoomWrite = { path: string; data: Record<string, unknown> };
type EmulatorTarget = { host: string; port: number };

const LOOPBACK_HOSTS: readonly string[] = ["127.0.0.1", "localhost"];

/** `err.code ?? "unknown"` for an error of unknown shape. */
function errorCode(error: unknown): string {
  const code = (error as { code?: unknown } | null | undefined)?.code;
  return typeof code === "string" ? code : "unknown";
}

function dataOf(snapshot: { docs: ReadonlyArray<{ data: () => Record<string, unknown> }> }): Record<string, unknown>[] {
  return snapshot.docs.map((entry) => entry.data());
}

/**
 * Read `VITE_FIRESTORE_EMULATOR` (host:port). Only loopback hosts are honoured, so a stray
 * deployment value can never point the page at a remote emulator.
 */
export function emulatorFromEnv(
  env: Record<string, string | undefined>,
): EmulatorTarget | undefined {
  const raw = env["VITE_FIRESTORE_EMULATOR"];
  if (typeof raw !== "string") return undefined;
  const value = raw.trim();
  const separator = value.lastIndexOf(":");
  if (separator <= 0 || separator === value.length - 1) return undefined;
  const host = value.slice(0, separator).trim().toLowerCase();
  const digits = value.slice(separator + 1).trim();
  if (!LOOPBACK_HOSTS.includes(host)) return undefined;
  if (!/^[0-9]+$/.test(digits)) return undefined;
  const port = Number(digits);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) return undefined;
  return { host, port };
}

export function createFirestoreRoomPort(
  app: unknown,
  opts?: { emulator?: EmulatorTarget },
): FirestoreRoomPort {
  const db = getFirestore(app as Parameters<typeof getFirestore>[0]);
  const emulator = opts?.emulator;
  if (emulator !== undefined) connectFirestoreEmulator(db, emulator.host, emulator.port);

  /** Full-document writes only: set without merge, split at the batch ceiling. */
  async function commit(writes: ReadonlyArray<RoomWrite>): Promise<void> {
    for (let start = 0; start < writes.length; start += CLOUD_LIMITS.batchMax) {
      const batch = writeBatch(db);
      for (const write of writes.slice(start, start + CLOUD_LIMITS.batchMax)) {
        batch.set(doc(db, write.path), write.data);
      }
      await batch.commit();
    }
  }

  function listenOrdered(
    collectionPath: string,
    cb: (docs: Record<string, unknown>[]) => void,
    onError: (code: string) => void,
  ): Unsubscribe {
    const ordered = query(collection(db, collectionPath), orderBy("lamport"));
    return onSnapshot(
      ordered,
      (snapshot) => { cb(dataOf(snapshot)); },
      (error) => { onError(errorCode(error)); },
    );
  }

  function listenDocs(
    collectionPath: string,
    cb: (docs: Record<string, unknown>[]) => void,
    onError: (code: string) => void,
  ): Unsubscribe {
    return onSnapshot(
      collection(db, collectionPath),
      (snapshot) => { cb(dataOf(snapshot)); },
      (error) => { onError(errorCode(error)); },
    );
  }

  async function getDocAt(path: string): Promise<Record<string, unknown> | null> {
    const snapshot = await readDoc(doc(db, path));
    const data = snapshot.exists() ? snapshot.data() : undefined;
    return data ?? null;
  }

  return {
    commit,
    listenOrdered,
    listenDocs,
    getDoc: getDocAt,
  };
}
