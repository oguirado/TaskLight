import { initializeApp } from "firebase/app";
import type { FirebaseApp } from "firebase/app";
import { initializeAppCheck, ReCaptchaEnterpriseProvider, CustomProvider } from "firebase/app-check";
import {
  connectAuthEmulator,
  getAuth,
  signInAnonymously as firebaseSignInAnonymously,
  onAuthStateChanged as firebaseOnAuthStateChanged,
  GoogleAuthProvider,
  signInWithPopup,
} from "firebase/auth";
import type { Auth, User } from "firebase/auth";
import type { FirebasePorts } from "./types";
import { authEmulatorFromEnv, authEmulatorUrl } from "../cloud/source_select";
import type { EmulatorTarget } from "../cloud/source_select";

export { authEmulatorFromEnv } from "../cloud/source_select";
export type { EmulatorTarget } from "../cloud/source_select";

function buildTimeAuthEmulator(): EmulatorTarget | undefined {
  try {
    const env = (import.meta as unknown as { env?: Record<string, string | undefined> }).env;
    return env === undefined ? undefined : authEmulatorFromEnv(env);
  } catch {
    return undefined;
  }
}

/**
 * Sole importer of firebase/app, firebase/app-check, firebase/auth. setDebugFlag writes
 * self.FIREBASE_APPCHECK_DEBUG_TOKEN. When `VITE_AUTH_EMULATOR` (loopback host:port) is set at
 * build time, getAuth points the SDK at the local Auth emulator; production builds set neither
 * emulator variable and stay on the real backends.
 */
export function createFirebasePorts(opts?: { authEmulator?: EmulatorTarget }): FirebasePorts {
  const authEmulator = opts?.authEmulator ?? buildTimeAuthEmulator();
  const emulatorConnected = new WeakSet<object>();
  return {
    initializeApp(cfg: Readonly<Record<string, string>>): unknown {
      return initializeApp(cfg);
    },
    setDebugFlag(v: string | true): void {
      (globalThis as unknown as Record<string, unknown>)["FIREBASE_APPCHECK_DEBUG_TOKEN"] = v;
    },
    newRecaptchaEnterpriseProvider(siteKey: string): unknown {
      return new ReCaptchaEnterpriseProvider(siteKey);
    },
    newDebugCompatibleProvider(): unknown {
      return new CustomProvider({
        getToken: () =>
          Promise.resolve({
            token: String(
              (globalThis as unknown as Record<string, unknown>)["FIREBASE_APPCHECK_DEBUG_TOKEN"] ?? "debug",
            ),
            expireTimeMillis: Date.now() + 3600000,
          }),
      });
    },
    initializeAppCheck(
      app: unknown,
      opts2: { provider: unknown; isTokenAutoRefreshEnabled: boolean },
    ): unknown {
      return initializeAppCheck(app as FirebaseApp, {
        provider: opts2.provider as never,
        isTokenAutoRefreshEnabled: opts2.isTokenAutoRefreshEnabled,
      });
    },
    getAuth(app: unknown): unknown {
      const auth = getAuth(app as FirebaseApp);
      if (authEmulator !== undefined && !emulatorConnected.has(auth)) {
        emulatorConnected.add(auth);
        connectAuthEmulator(auth, authEmulatorUrl(authEmulator), { disableWarnings: true });
      }
      return auth;
    },
    signInAnonymously(auth: unknown): Promise<{ uid: string }> {
      return firebaseSignInAnonymously(auth as Auth).then((cred) => ({ uid: cred.user.uid }));
    },
    onAuthStateChanged(
      auth: unknown,
      cb: (u: { uid: string; isAnonymous: boolean } | null) => void,
    ): () => void {
      const map = (u: User | null): void => {
        if (u === null) cb(null);
        else cb({ uid: u.uid, isAnonymous: u.isAnonymous });
      };
      return firebaseOnAuthStateChanged(auth as Auth, map);
    },
    signInWithGooglePopup(auth: unknown): Promise<{ uid: string }> {
      const provider = new GoogleAuthProvider();
      return signInWithPopup(auth as Auth, provider).then((cred) => ({ uid: cred.user.uid }));
    },
  };
}
