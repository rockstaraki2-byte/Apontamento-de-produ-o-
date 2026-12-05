import { initializeApp } from "firebase/app";
import { getAuth } from "firebase/auth";
import { initializeFirestore, persistentLocalCache, persistentMultipleTabManager } from "firebase/firestore";
import { getStorage } from "firebase/storage";
import { getMessaging, isSupported } from "firebase/messaging";
import config from "../firebase-applet-config.json";

const firebaseConfig = {
  apiKey: config.apiKey,
  authDomain: config.authDomain,
  projectId: config.projectId,
  storageBucket: config.storageBucket,
  messagingSenderId: config.messagingSenderId,
  appId: config.appId,
};

export const app = initializeApp(firebaseConfig);
export const auth = getAuth(app);
export const storage = getStorage(app);
const isServer = typeof window === "undefined";

export const db = initializeFirestore(
  app,
  isServer
    ? { experimentalForceLongPolling: true }
    : {
        localCache: persistentLocalCache({
          // Keep the persisted cache bounded. Tenant access remains scoped by
          // the authenticated queries and Firestore security rules.
          cacheSizeBytes: 20 * 1024 * 1024,
          // Multiple ApontaPRO windows must coordinate the same IndexedDB cache.
          // Single-tab persistence loses the exclusive lock in a second window
          // and leaves pending order writes stranded in the local sync queue.
          tabManager: persistentMultipleTabManager(),
        }),
        experimentalForceLongPolling: true,
      },
  config.firestoreDatabaseId,
);

export const messagingPromise = isServer
  ? Promise.resolve(null)
  : isSupported().then((supported) =>
      supported ? getMessaging(app) : null,
    );
