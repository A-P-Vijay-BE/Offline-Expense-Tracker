export const firebaseConfig = {
  apiKey: import.meta.env.VITE_FIREBASE_API_KEY || "",
  authDomain: import.meta.env.VITE_FIREBASE_AUTH_DOMAIN || "",
  projectId: import.meta.env.VITE_FIREBASE_PROJECT_ID || "",
  storageBucket: import.meta.env.VITE_FIREBASE_STORAGE_BUCKET || "",
  messagingSenderId: import.meta.env.VITE_FIREBASE_MESSAGING_SENDER_ID || "",
  appId: import.meta.env.VITE_FIREBASE_APP_ID || "",
  measurementId: import.meta.env.VITE_FIREBASE_MEASUREMENT_ID || "",
};

export const appSettings = {
  currency: "INR",
  locale: "en-IN",
};

// ── Web Push Configuration ─────────────────────────────────────────────────
// These enable REAL background push notifications via Cloudflare Worker.
// Generate keys with: cd cloudflare-worker && node generate-vapid-keys.mjs
export const pushConfig = {
  /** VAPID public key (base64url, 65-byte uncompressed EC P-256 point) */
  vapidPublicKey: import.meta.env.VITE_VAPID_PUBLIC_KEY || "",

  /** Cloudflare Worker URL (e.g., "https://water-reminder-push.your-name.workers.dev") */
  workerUrl: import.meta.env.VITE_PUSH_WORKER_URL || "",

  /** API key for authenticating with the Worker */
  apiKey: import.meta.env.VITE_PUSH_API_KEY || "",
};
