// ── Web Push Subscription Manager ──────────────────────────────────────────
// Handles subscribing to Web Push via the browser's PushManager API and
// syncing the subscription + water rotation schedules to the Cloudflare Worker.
//
// Architecture:
//   App ──subscribe──▶ Browser PushManager (gets endpoint + keys)
//   App ──POST /subscribe──▶ Cloudflare Worker ──stores──▶ KV
//   App ──POST /sync──▶ Cloudflare Worker ──updates──▶ KV (schedule data)
//
// The Worker uses the schedule data to decide WHO to push to daily.
// The push just WAKES the SW — the SW checks IndexedDB for the actual data.

import { pushConfig } from "./firebase-config.js";
import { getSetting, putSetting } from "./local-db.js";

// ── Constants ──────────────────────────────────────────────────────────────
const PUSH_SUB_SETTING = "push-subscription";
const PUSH_SYNC_PENDING = "push-sync-pending";
const PUSH_ENABLED_SETTING = "push-enabled";

// ── Helpers ────────────────────────────────────────────────────────────────

/**
 * Build schedule data for syncing rotations to the Worker.
 * Includes postpone info so the Worker can skip original dates
 * even if cycle math would otherwise match them.
 *
 * @param {Array} rotations — active water rotations from IndexedDB
 * @returns {Array} schedule data for the Worker
 */
function buildScheduleData(rotations) {
  return rotations
    .filter((r) => r.active && !r.deleted)
    .map((r) => {
      const data = {
        id: r.id,
        name: r.name,
        nextDate: r.nextDate,
        cycleDays: r.cycleDays,
        reminderTime: r.reminderTime || "17:30",
      };
      // Include postpone info so the worker can skip the original date
      if (r.status === "postponed" && r.history?.length) {
        const lastPostpone = r.history.find((h) => h.status === "postponed");
        if (lastPostpone?.date) {
          data.postponedFromDate = lastPostpone.date;
        }
      }
      return data;
    });
}

/**
 * Convert a base64url-encoded VAPID public key to a Uint8Array
 * (required by PushManager.subscribe's applicationServerKey).
 */
function urlBase64ToUint8Array(base64String) {
  const padding = "=".repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, "+").replace(/_/g, "/");
  const raw = atob(base64);
  const arr = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) arr[i] = raw.charCodeAt(i);
  return arr;
}

/**
 * Get a stable user ID. Prefers Firebase Auth UID; falls back to a
 * locally-generated UUID persisted in IndexedDB.
 */
async function getUserId() {
  // Try Firebase Auth first
  try {
    const { auth } = await import("./firebase.js");
    if (auth?.currentUser?.uid) return auth.currentUser.uid;
  } catch (_) { /* Firebase may not be configured */ }

  // Fallback: persistent local UUID
  let localId = await getSetting("push-user-id");
  if (!localId) {
    localId = crypto.randomUUID();
    await putSetting("push-user-id", localId);
  }
  return localId;
}

// ── Push Subscription ──────────────────────────────────────────────────────

/**
 * Check if Web Push is supported and configured.
 */
export function isPushSupported() {
  return (
    "serviceWorker" in navigator &&
    "PushManager" in window &&
    pushConfig.vapidPublicKey &&
    pushConfig.workerUrl
  );
}

/**
 * Check if the user is currently subscribed to push.
 */
export async function isPushSubscribed() {
  if (!isPushSupported()) return false;
  try {
    const reg = await navigator.serviceWorker.ready;
    const sub = await reg.pushManager.getSubscription();
    return !!sub;
  } catch (_) {
    return false;
  }
}

/**
 * Subscribe to Web Push and register with the Cloudflare Worker.
 * Call this when the user enables push notifications.
 *
 * @param {Array} rotations — current water rotation objects to sync
 * @returns {{ success: boolean, error?: string }}
 */
export async function subscribeToPush(rotations = []) {
  if (!isPushSupported()) {
    return { success: false, error: "Push notifications not supported on this device" };
  }

  try {
    const reg = await navigator.serviceWorker.ready;

    // Check for existing subscription
    let subscription = await reg.pushManager.getSubscription();

    if (!subscription) {
      // Subscribe with VAPID public key
      subscription = await reg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToUint8Array(pushConfig.vapidPublicKey),
      });
    }

    // Send subscription + schedule to Worker
    const userId = await getUserId();
    const scheduleData = buildScheduleData(rotations);

    const response = await fetch(`${pushConfig.workerUrl}/subscribe`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${pushConfig.apiKey}`,
      },
      body: JSON.stringify({
        userId,
        subscription: subscription.toJSON(),
        rotations: scheduleData,
      }),
    });

    if (!response.ok) {
      const errText = await response.text().catch(() => "Unknown error");
      throw new Error(`Server error ${response.status}: ${errText}`);
    }

    // Persist locally
    await putSetting(PUSH_SUB_SETTING, subscription.toJSON());
    await putSetting(PUSH_ENABLED_SETTING, true);
    await putSetting(PUSH_SYNC_PENDING, false);

    console.log("[Push] ✅ Subscribed and synced to Worker");
    return { success: true };
  } catch (err) {
    console.error("[Push] Subscribe failed:", err);

    // If we have a subscription but Worker sync failed, queue for retry
    try {
      const reg = await navigator.serviceWorker.ready;
      const sub = await reg.pushManager.getSubscription();
      if (sub) {
        await putSetting(PUSH_SUB_SETTING, sub.toJSON());
        await putSetting(PUSH_SYNC_PENDING, true);
      }
    } catch (_) { /* ignore */ }

    return { success: false, error: err.message };
  }
}

/**
 * Unsubscribe from Web Push and deregister from the Worker.
 */
export async function unsubscribeFromPush() {
  try {
    const reg = await navigator.serviceWorker.ready;
    const subscription = await reg.pushManager.getSubscription();
    if (subscription) {
      await subscription.unsubscribe();
    }

    // Tell Worker to remove this user
    const userId = await getUserId();
    await fetch(`${pushConfig.workerUrl}/unsubscribe`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${pushConfig.apiKey}`,
      },
      body: JSON.stringify({ userId }),
    }).catch(() => { /* best-effort */ });

    await putSetting(PUSH_SUB_SETTING, null);
    await putSetting(PUSH_ENABLED_SETTING, false);
    await putSetting(PUSH_SYNC_PENDING, false);

    console.log("[Push] 🔕 Unsubscribed from push");
    return { success: true };
  } catch (err) {
    console.error("[Push] Unsubscribe failed:", err);
    return { success: false, error: err.message };
  }
}

// ── Schedule Sync ──────────────────────────────────────────────────────────
// When rotations change (create/edit/delete/complete/postpone), sync the
// updated schedule to the Worker so it knows who to push on which day.

/**
 * Sync water rotation schedules to the Worker.
 * Call this after any rotation change (save, complete, postpone, delete).
 *
 * @param {Array} rotations — current active water rotations
 */
export async function syncScheduleToWorker(rotations = []) {
  if (!pushConfig.workerUrl || !pushConfig.apiKey) return;

  // Check if push is enabled
  const enabled = await getSetting(PUSH_ENABLED_SETTING);
  if (!enabled) return;

  try {
    const userId = await getUserId();
    const scheduleData = buildScheduleData(rotations);

    const response = await fetch(`${pushConfig.workerUrl}/sync`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${pushConfig.apiKey}`,
      },
      body: JSON.stringify({ userId, rotations: scheduleData }),
    });

    if (!response.ok) throw new Error(`Sync failed: ${response.status}`);

    await putSetting(PUSH_SYNC_PENDING, false);
    console.log("[Push] 📡 Schedule synced to Worker");
  } catch (err) {
    console.warn("[Push] Schedule sync failed (will retry):", err.message);
    await putSetting(PUSH_SYNC_PENDING, true);
  }
}

/**
 * Retry any pending syncs that failed earlier (e.g., due to being offline).
 * Call this when the app comes online or becomes visible.
 *
 * @param {Array} rotations — current active water rotations
 */
export async function retryPendingSync(rotations = []) {
  try {
    const pending = await getSetting(PUSH_SYNC_PENDING);
    if (!pending) return;

    const enabled = await getSetting(PUSH_ENABLED_SETTING);
    if (!enabled) return;

    // Also re-check the subscription is still valid
    const reg = await navigator.serviceWorker.ready;
    const subscription = await reg.pushManager.getSubscription();

    if (!subscription) {
      // Subscription was lost (browser cleared it) — re-subscribe
      console.log("[Push] Subscription lost, re-subscribing...");
      await subscribeToPush(rotations);
      return;
    }

    // Just sync the schedule
    await syncScheduleToWorker(rotations);
  } catch (err) {
    console.warn("[Push] Retry sync failed:", err.message);
  }
}

/**
 * Ensure the Worker has the CURRENT push subscription endpoint + rotations.
 * Chrome may silently change the push endpoint at any time; if the Worker
 * has a stale endpoint, pushes return 404/410 and the user silently loses
 * notifications. Call this on EVERY app open (visibility change to foreground).
 *
 * This is lightweight: it always POSTs to /subscribe which is an upsert.
 * Includes a concurrency guard to prevent duplicate network requests when
 * called from both startup timeout and visibility change handler.
 *
 * Also handles pending retries (replaces separate retryPendingSync calls).
 *
 * @param {Array} rotations — current active water rotations
 */
let _syncInProgress = false;

export async function ensureSubscriptionSynced(rotations = []) {
  if (!isPushSupported()) return;
  if (_syncInProgress) return; // Concurrency guard

  _syncInProgress = true;
  try {
    const enabled = await getSetting(PUSH_ENABLED_SETTING);
    if (!enabled) return;

    const reg = await navigator.serviceWorker.ready;
    const subscription = await reg.pushManager.getSubscription();

    if (!subscription) {
      // Subscription was lost — re-subscribe from scratch
      console.log("[Push] 🔄 Subscription lost, re-subscribing...");
      await subscribeToPush(rotations);
      return;
    }

    // Check if the endpoint has changed since last sync
    const savedSub = await getSetting(PUSH_SUB_SETTING);
    const endpointChanged = !savedSub || savedSub.endpoint !== subscription.endpoint;

    if (endpointChanged) {
      // Endpoint changed! Must re-register with Worker
      console.log("[Push] 🔄 Endpoint changed — re-syncing subscription to Worker");
      await subscribeToPush(rotations);
    } else {
      // Endpoint same — just sync rotations (lightweight)
      await syncScheduleToWorker(rotations);
    }
  } catch (err) {
    console.warn("[Push] Subscription sync check failed:", err.message);
  } finally {
    _syncInProgress = false;
  }
}

/**
 * Get the current push notification status.
 * @returns {Promise<{ supported: boolean, subscribed: boolean, enabled: boolean, pendingSync: boolean }>}
 */
export async function getPushStatus() {
  const supported = isPushSupported();
  const subscribed = supported ? await isPushSubscribed() : false;
  const enabled = !!(await getSetting(PUSH_ENABLED_SETTING));
  const pendingSync = !!(await getSetting(PUSH_SYNC_PENDING));

  return { supported, subscribed, enabled, pendingSync };
}
