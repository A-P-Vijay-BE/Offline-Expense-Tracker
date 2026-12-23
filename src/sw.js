// ── Custom Service Worker ────────────────────────────────────────────────────
// Extends Workbox precaching with background water rotation reminders.
// Uses MULTIPLE strategies to maximize notification reliability:
//  1) Periodic Background Sync  — wakes SW even when app is closed (~1h+)
//  2) One-shot Background Sync  — fires on connectivity changes
//  3) SW Lifecycle piggybacking — checks on install, activate, fetch events
//  4) Main-thread heartbeat     — messages from app keep SW alive in background
//  5) postMessage               — immediate check when app opens

import { precacheAndRoute, cleanupOutdatedCaches, createHandlerBoundToURL } from "workbox-precaching";
import { clientsClaim } from "workbox-core";
import { registerRoute, NavigationRoute } from "workbox-routing";
import { CacheFirst } from "workbox-strategies";
import { ExpirationPlugin } from "workbox-expiration";
import { CacheableResponsePlugin } from "workbox-cacheable-response";

// ── Workbox Precaching & Routing ────────────────────────────────────────────

self.skipWaiting();
clientsClaim();
cleanupOutdatedCaches();

// Precache all built assets (injected by VitePWA at build time)
precacheAndRoute(self.__WB_MANIFEST);

// SPA navigation fallback
const navHandler = createHandlerBoundToURL("/index.html");
registerRoute(new NavigationRoute(navHandler));

// Runtime caching: Tesseract.js CDN
registerRoute(
  /cdn\.jsdelivr\.net\/npm\/tesseract/,
  new CacheFirst({
    cacheName: "tesseract-cache",
    plugins: [
      new ExpirationPlugin({ maxEntries: 10, maxAgeSeconds: 30 * 24 * 60 * 60 }),
      new CacheableResponsePlugin({ statuses: [0, 200] }),
    ],
  })
);

// Runtime caching: Web fonts
registerRoute(
  /\.(woff2?|ttf|otf)$/,
  new CacheFirst({
    cacheName: "font-cache",
    plugins: [
      new ExpirationPlugin({ maxEntries: 10, maxAgeSeconds: 365 * 24 * 60 * 60 }),
    ],
  })
);

// ── Water Rotation Reminder (Background) ────────────────────────────────────
// These functions run entirely within the service worker, using raw IndexedDB
// (the `idb` library isn't available here). This allows reminders to fire
// even when the main app tab is closed.

const DB_NAME = "my-expense-tracker";
const DB_VERSION = 7;
const WATER_STORE = "waterRotations";
const SETTINGS_STORE = "settings";

/**
 * Open IndexedDB directly (raw API, no idb wrapper).
 * @returns {Promise<IDBDatabase>}
 */
function openDatabase() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onerror = () => reject(req.error);
    req.onsuccess = () => resolve(req.result);
    // If the DB doesn't exist yet or needs upgrade, don't create stores here —
    // the main app handles that. Just open read-only.
    req.onupgradeneeded = () => {
      // Close and reject — the main app must initialize the DB first
      req.transaction.abort();
      reject(new Error("DB not initialized yet"));
    };
  });
}

/**
 * Get all active water rotations from IndexedDB.
 * @returns {Promise<Array>}
 */
async function getActiveRotations() {
  const db = await openDatabase();
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(WATER_STORE, "readonly");
      const store = tx.objectStore(WATER_STORE);
      const req = store.getAll();
      req.onsuccess = () => resolve((req.result || []).filter((r) => r.active));
      req.onerror = () => reject(req.error);
    });
  } finally {
    db.close();
  }
}

/**
 * Read a setting from IndexedDB.
 * @param {string} key
 * @returns {Promise<any>}
 */
async function getSetting(key) {
  const db = await openDatabase();
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(SETTINGS_STORE, "readonly");
      const store = tx.objectStore(SETTINGS_STORE);
      const req = store.get(key);
      req.onsuccess = () => resolve(req.result ? req.result.value : null);
      req.onerror = () => reject(req.error);
    });
  } finally {
    db.close();
  }
}

/**
 * Write a setting to IndexedDB.
 * @param {string} key
 * @param {any} value
 */
async function putSetting(key, value) {
  const db = await openDatabase();
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(SETTINGS_STORE, "readwrite");
      const store = tx.objectStore(SETTINGS_STORE);
      const req = store.put({ key, value });
      req.onsuccess = () => resolve();
      req.onerror = () => reject(req.error);
    });
  } finally {
    db.close();
  }
}

/** Today as "YYYY-MM-DD" in local time */
function todayKey() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/**
 * Check if the current time is at or past the rotation's reminder time.
 * @param {{ reminderTime: string }} rotation — reminderTime as "HH:MM"
 * @returns {boolean}
 */
function isReminderTime(rotation) {
  if (!rotation.reminderTime) return true; // No time set → always due
  const [h, m] = rotation.reminderTime.split(":").map(Number);
  if (Number.isNaN(h) || Number.isNaN(m)) return true;
  const now = new Date();
  return now.getHours() > h || (now.getHours() === h && now.getMinutes() >= m);
}

/** Throttle: skip checks within 10 seconds of the last one */
let _lastCheckTs = 0;
const CHECK_THROTTLE_MS = 10_000;

/**
 * Check all active rotations and show notifications for due ones.
 * Uses a persistent "shown" record in IndexedDB Settings store to avoid
 * duplicate notifications across SW restarts.
 *
 * KEY FIX: Also handles stale nextDate using cycle-based calculation,
 * and ALWAYS re-registers one-shot sync to create a continuous self-waking loop.
 */
async function checkAndNotify() {
  const now = Date.now();
  if (now - _lastCheckTs < CHECK_THROTTLE_MS) return;
  _lastCheckTs = now;

  try {
    const rotations = await getActiveRotations();
    const today = todayKey();

    // Load the set of already-shown notification keys from DB
    const shownRaw = (await getSetting("sw-shown-notifications")) || [];
    const shownSet = new Set(shownRaw);

    let newShown = false;
    let hasPendingReminders = false;

    for (const rot of rotations) {
      // Check if due today — either exact match or cycle-based calculation
      const isDueToday = rot.nextDate === today || isRotationDueBySchedule(rot, today);
      if (!isDueToday) continue;

      if (!isReminderTime(rot)) {
        // Not time yet, but it's due today — worth re-checking later
        hasPendingReminders = true;
        continue;
      }

      const key = `${rot.id}:${today}`;
      if (shownSet.has(key)) continue;

      // Show notification via service worker registration.
      // UNIFIED TAG: `water-${rot.id}` — same tag across ALL notification paths
      // (periodic sync, push, postMessage, one-shot sync, direct fallback).
      // The browser auto-deduplicates notifications with the same tag.
      await self.registration.showNotification(`🚰 ${rot.name}`, {
        body: "Innikku thanneer murai! 💧 (Tonight is your water turn)",
        tag: `water-${rot.id}`,
        icon: "/icons/icon-192.png",
        badge: "/icons/icon-192.png",
        requireInteraction: true,
        renotify: false,
        data: { rotationId: rot.id, type: "water-reminder", url: "/" },
      });

      shownSet.add(key);
      newShown = true;
    }

    if (newShown) {
      // Persist the shown set (keep only today's entries)
      const todayEntries = [...shownSet].filter((k) => k.endsWith(`:${today}`));
      await putSetting("sw-shown-notifications", todayEntries);
    }

    // ALWAYS re-register one-shot sync to create a continuous self-waking loop.
    // This is the key to keeping the SW alive — each sync event triggers a
    // re-registration, so the SW keeps getting woken up by the browser.
    if ("sync" in self.registration) {
      try {
        await self.registration.sync.register("water-reminder-check");
      } catch (_) { /* sync may not be supported */ }
    }

    // Also try to keep periodic sync alive
    if (hasPendingReminders && "periodicSync" in self.registration) {
      try {
        await self.registration.periodicSync.register("water-reminder-frequent", {
          minInterval: 30 * 60 * 1000,
        });
      } catch (_) { /* periodic sync may not be granted */ }
    }
  } catch (err) {
    // Silently fail — DB may not be initialized yet or no rotations exist
    console.warn("[SW] Water reminder check failed:", err);
  }
}


// ── SW Lifecycle Piggybacking ───────────────────────────────────────────────
// Check reminders on EVERY SW wake-up — install, activate, and periodic events.
// This maximizes the chances of firing notifications even without a push server.

self.addEventListener("install", (event) => {
  // Don't delay install, but fire-and-forget a reminder check
  event.waitUntil(
    self.skipWaiting().then(() => checkAndNotify()).catch(() => {})
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    Promise.all([
      self.clients.claim(),
      checkAndNotify().catch(() => {}),
    ])
  );
});


// ── Periodic Background Sync ────────────────────────────────────────────────
// Fires even when the app is closed. We register with 1-hour interval;
// Chrome may adjust based on site engagement. For installed PWAs with daily
// use (like this expense tracker), it fires reasonably frequently.

self.addEventListener("periodicsync", (event) => {
  if (event.tag === "water-reminder-check" || event.tag === "water-reminder-frequent") {
    event.waitUntil(checkAndNotify());
  }
});

// ── Regular Sync (Fallback) ─────────────────────────────────────────────────
// One-shot sync fires on connectivity changes or when the browser decides to.
// We re-register after each check to create a continuous wake-up cycle.

self.addEventListener("sync", (event) => {
  if (event.tag === "water-reminder-check") {
    event.waitUntil(checkAndNotify());
  }
});

// ── Notification Click ──────────────────────────────────────────────────────
// When the user clicks a water reminder notification, focus or open the app.

self.addEventListener("notificationclick", (event) => {
  event.notification.close();

  const urlToOpen = event.notification.data?.url || "/";

  event.waitUntil(
    clients.matchAll({ type: "window", includeUncontrolled: true }).then((windowClients) => {
      // Focus existing app window if available
      for (const client of windowClients) {
        if (new URL(client.url).pathname === "/" && "focus" in client) {
          return client.focus();
        }
      }
      // Otherwise open a new window
      return clients.openWindow(urlToOpen);
    })
  );
});

// ── Web Push Handler ───────────────────────────────────────────────────────
// THIS IS THE KEY FEATURE for reliable background notifications.
// The Cloudflare Worker sends us a push (empty payload) when it determines
// that the user has a water rotation due today. The SW wakes up — even if
// the app hasn't been opened for days — checks IndexedDB, and shows the
// notification. This is the same mechanism WhatsApp/Gmail use.

self.addEventListener("push", (event) => {
  console.log("[SW] 🔔 Push received!");

  event.waitUntil(
    (async () => {
      try {
        // ── Check for custom message payload ──────────────────────────
        let pushData = null;
        if (event.data) {
          try {
            pushData = event.data.json();
          } catch {
            // Not JSON — could be plain text
            const text = event.data.text();
            if (text) pushData = { type: "custom", title: "📱 My Expenses", body: text };
          }
        }

        // If we have a custom message, show it and return
        if (pushData && (pushData.type === "custom" || pushData.type === "message")) {
          await self.registration.showNotification(pushData.title || "📱 My Expenses", {
            body: pushData.body || "You have a new message",
            tag: pushData.tag || `msg-${Date.now()}`,
            icon: pushData.icon || "/icons/icon-192.png",
            badge: "/icons/icon-192.png",
            requireInteraction: false,
            vibrate: [200, 100, 200],
            data: { type: pushData.type, url: "/", timestamp: pushData.timestamp },
            actions: pushData.actions || [
              { action: "open", title: "Open App" },
            ],
          });
          console.log(`[SW] 💬 Custom message shown: "${(pushData.body || "").slice(0, 50)}"`);
          return; // Done — don't fall through to water rotation checks
        }

        // ── Default: Water rotation reminder check ────────────────────
        const rotations = await getActiveRotations();
        const today = todayKey();
        let notified = false;

        for (const rot of rotations) {
          if (rot.nextDate !== today) {
            // Also check if today falls on a cycle boundary
            // (nextDate may be stale if user hasn't opened app)
            if (!isRotationDueBySchedule(rot, today)) continue;
          }

          const key = `push:${rot.id}:${today}`;

          // Check shown-notifications to avoid duplicates
          const shownRaw = (await getSetting("sw-shown-notifications")) || [];
          if (shownRaw.includes(key)) continue;

          // UNIFIED TAG: `water-${rot.id}` — same across all paths for dedup
          await self.registration.showNotification(`🚰 ${rot.name}`, {
            body: "Innikku thanneer murai! 💧 (Tonight is your water turn)",
            tag: `water-${rot.id}`,
            icon: "/icons/icon-192.png",
            badge: "/icons/icon-192.png",
            requireInteraction: true,
            renotify: false,
            vibrate: [200, 100, 200, 100, 200],
            data: { rotationId: rot.id, type: "water-push-reminder", url: "/" },
            actions: [
              { action: "open", title: "Open App" },
              { action: "done", title: "Done ✅" },
            ],
          });

          // Mark as shown
          shownRaw.push(key);
          await putSetting(
            "sw-shown-notifications",
            shownRaw.filter((k) => k.endsWith(`:${today}`))
          );
          notified = true;
        }

        // If push arrived but no rotation is due, show a helpful notification.
        // Chrome REQUIRES a visible notification for every push event.
        if (!notified) {
          await self.registration.showNotification("📱 My Expenses", {
            body: "Nee nalla track pannra! Open the app to see your progress 💪",
            tag: "push-general",
            icon: "/icons/icon-192.png",
            badge: "/icons/icon-192.png",
            vibrate: [200, 100, 200],
            data: { type: "general-push", url: "/" },
            actions: [{ action: "open", title: "Open App" }],
          });
          console.log("[SW] Push received, no rotation due — showed general notification");
        }
      } catch (err) {
        console.error("[SW] Push handler error:", err);
        // Fallback: show a generic notification so Chrome doesn't complain
        await self.registration.showNotification("💧 Water Reminder", {
          body: "Open the app to check your water schedule",
          tag: "water-push-fallback",
          icon: "/icons/icon-192.png",
          data: { type: "water-push-fallback", url: "/" },
        });
      }
    })()
  );
});

/**
 * Check if a rotation is due today based on cycle calculation.
 * Works even if nextDate is stale (user hasn't opened app to advance it).
 */
function isRotationDueBySchedule(rot, today) {
  if (!rot.active) return false;
  const anchor = new Date(rot.nextDate + "T00:00:00");
  const todayDate = new Date(today + "T00:00:00");
  const diffMs = todayDate.getTime() - anchor.getTime();
  const diffDays = Math.round(diffMs / 86400000);
  if (diffDays < 0) return false;
  return diffDays % rot.cycleDays === 0;
}

// ── Message Handler ─────────────────────────────────────────────────────────
// The main thread can ask us to check reminders immediately via postMessage.
// Also handles the background heartbeat: the app sends HEARTBEAT messages
// every 60 seconds while the tab is in the background, keeping the SW alive.

self.addEventListener("message", (event) => {
  if (event.data?.type === "CHECK_WATER_REMINDERS" || event.data?.type === "HEARTBEAT") {
    event.waitUntil(checkAndNotify());
  }

  // Clear shown notifications cache (e.g. at midnight)
  if (event.data?.type === "RESET_SHOWN_NOTIFICATIONS") {
    event.waitUntil(putSetting("sw-shown-notifications", []));
  }
});
