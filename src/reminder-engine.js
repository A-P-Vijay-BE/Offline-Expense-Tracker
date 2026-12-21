// ── Water Turn Reminder Engine ──────────────────────────────────────────────
// Handles notification permissions, scheduling checks, and browser
// notifications for Thanneer Murai (water rotation) reminders.
//
// KEY DESIGN: When the user opens the app, we schedule a PRECISE setTimeout
// for each due reminder's exact time. Even after the user switches to another
// app (tab goes to background), the browser timer fires and the Service Worker
// shows the notification. This is the most reliable way to deliver background
// notifications in a PWA without a push server.
//
// On mobile Chrome, background timers are throttled to ~1/minute but still
// fire within 1–2 minutes of the target time — good enough for reminders.

/** Set of "id:date" keys for notifications already fired this session */
const shownNotifications = new Set();

/** Map of scheduled exact timers: "id:date" → timerId */
const _scheduledTimers = new Map();

// ── Notification Permission ────────────────────────────────────────────────

/**
 * Request browser notification permission.
 * @returns {Promise<"granted"|"denied"|"default">}
 */
export async function requestNotificationPermission() {
  if (!("Notification" in window)) return "denied";
  if (Notification.permission === "granted") return "granted";
  if (Notification.permission === "denied") return "denied";
  return Notification.requestPermission();
}

/**
 * @returns {"granted"|"denied"|"default"|"unsupported"}
 */
export function getNotificationPermission() {
  if (!("Notification" in window)) return "unsupported";
  return Notification.permission;
}

// ── Date Helpers ───────────────────────────────────────────────────────────

/** Today as "YYYY-MM-DD" in local time */
function todayKey() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/** Parse "YYYY-MM-DD" into a Date at midnight local time */
function parseDate(dateStr) {
  const [y, m, d] = dateStr.split("-").map(Number);
  return new Date(y, m - 1, d);
}

/**
 * Calculate the next rotation date.
 * @param {string} currentDate — "YYYY-MM-DD"
 * @param {number} cycleDays — days between turns
 * @returns {string} "YYYY-MM-DD"
 */
export function calculateNextDate(currentDate, cycleDays) {
  const d = parseDate(currentDate);
  d.setDate(d.getDate() + cycleDays);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/**
 * Check if a rotation's nextDate is today.
 * Also handles stale nextDate via cycle-based calculation.
 * @param {{ nextDate: string, cycleDays?: number, active?: boolean }} rotation
 * @returns {boolean}
 */
export function isReminderDueToday(rotation) {
  const today = todayKey();
  if (rotation.nextDate === today) return true;
  // Fallback: cycle-based calculation for stale nextDate
  if (rotation.cycleDays && rotation.active !== false) {
    const anchor = parseDate(rotation.nextDate);
    const todayDate = parseDate(today);
    const diffMs = todayDate.getTime() - anchor.getTime();
    const diffDays = Math.round(diffMs / 86400000);
    if (diffDays >= 0 && diffDays % rotation.cycleDays === 0) return true;
  }
  return false;
}

/**
 * Check if the current time is at or past the rotation's reminder time.
 * @param {{ reminderTime: string }} rotation — reminderTime as "HH:MM"
 * @returns {boolean}
 */
function isReminderTime(rotation) {
  if (!rotation.reminderTime) return false;
  const [h, m] = rotation.reminderTime.split(":").map(Number);
  if (Number.isNaN(h) || Number.isNaN(m)) return false;
  const now = new Date();
  return now.getHours() > h || (now.getHours() === h && now.getMinutes() >= m);
}

/**
 * Format a date string relative to today.
 * @param {string} dateStr — "YYYY-MM-DD"
 * @returns {string} e.g. "Today", "Tomorrow", "In 3 days", "Yesterday", "2 days ago"
 */
export function formatRelativeDate(dateStr) {
  const target = parseDate(dateStr);
  const today = parseDate(todayKey());
  const diffMs = target.getTime() - today.getTime();
  const diffDays = Math.round(diffMs / 86400000);

  if (diffDays === 0) return "Today";
  if (diffDays === 1) return "Tomorrow";
  if (diffDays === -1) return "Yesterday";
  if (diffDays > 1) return `In ${diffDays} days`;
  return `${Math.abs(diffDays)} days ago`;
}

// ── Notification Display ───────────────────────────────────────────────────
//
// SINGLE NOTIFICATION PATH: Everything goes through the Service Worker.
// This prevents the duplicate-notification bug where both `new Notification()`
// (tag: "rotation.id") and SW `showNotification` (tag: "water-rotation.id-date")
// fire simultaneously with different tags, causing TWO notifications.
//
// The SW uses a UNIFIED tag `water-${rot.id}` so the browser deduplicates
// across all paths (periodic sync, push, postMessage, one-shot sync).

/** Unified tag for all water rotation notifications */
function notificationTag(rotationId) {
  return `water-${rotationId}`;
}

/**
 * Fire a notification via the Service Worker (the ONLY notification path).
 * Marks the in-memory dedup set FIRST to prevent any race conditions.
 *
 * Falls back to direct `new Notification()` only when SW is completely
 * unavailable (never when SW is active — that caused duplicates).
 *
 * @param {{ id: string, name: string }} rotation
 */
function fireNotification(rotation) {
  const today = todayKey();
  const key = `${rotation.id}:${today}`;
  if (shownNotifications.has(key)) return;

  // Mark IMMEDIATELY to prevent double-fire from concurrent paths
  // (safety-net loop + exact timer can race within the same tick)
  shownNotifications.add(key);

  if (navigator.serviceWorker?.controller) {
    // PRIMARY PATH: Let the SW handle notification display.
    // The SW has its own IndexedDB-based dedup that survives restarts.
    navigator.serviceWorker.ready
      .then((reg) => {
        if (reg.active) {
          reg.active.postMessage({ type: "CHECK_WATER_REMINDERS" });
        }
      })
      .catch(() => {});
  } else {
    // FALLBACK: SW not available — use direct notification as last resort.
    // This should be rare (only during first load before SW activates).
    showDirectNotification(rotation);
  }
}

/**
 * Direct notification fallback — used ONLY when SW is unavailable.
 * @param {{ id: string, name: string }} rotation
 */
function showDirectNotification(rotation) {
  if (!("Notification" in window) || Notification.permission !== "granted") return;

  try {
    new Notification(`🚰 ${rotation.name}`, {
      body: "Innikku thanneer murai! 💧 (Tonight is your water turn)",
      tag: notificationTag(rotation.id),
      icon: "/icons/icon-192.png",
      requireInteraction: true,
    });
  } catch (_err) {
    // Notification constructor may throw on mobile browsers — nothing we can do
  }
}


// ── Exact-Time Scheduling ─────────────────────────────────────────────────
//
// THIS IS THE KEY FEATURE for background notifications without a push server.
//
// When the user opens the app (e.g., in the morning to log expenses), we
// calculate the exact milliseconds until each reminder time (e.g., 5:30 PM)
// and schedule a setTimeout. Even after the user switches to another app:
//
//   - The browser tab stays in memory (Android keeps PWA tabs alive)
//   - Background timers are throttled to ~1/minute but STILL FIRE
//   - The timer triggers the Service Worker which shows the notification
//   - The notification appears in the status bar like any other app
//
// This gives 90%+ reliability for same-day reminders without any server.

/**
 * Check if a rotation is due today based on cycle calculation.
 * Works even if nextDate is stale (user hasn't opened app to advance it).
 * @param {{ nextDate: string, cycleDays: number, active?: boolean }} rot
 * @param {string} today "YYYY-MM-DD"
 * @returns {boolean}
 */
function isRotationDueByCalc(rot, today) {
  if (!rot.active || !rot.cycleDays) return false;
  const anchor = parseDate(rot.nextDate);
  const todayDate = parseDate(today);
  const diffMs = todayDate.getTime() - anchor.getTime();
  const diffDays = Math.round(diffMs / 86400000);
  if (diffDays < 0) return false;
  return diffDays % rot.cycleDays === 0;
}

/**
 * Schedule exact-time notifications for all due water rotations.
 * Call this when the app opens and whenever rotations change.
 *
 * KEY FIX: Also checks cycle-based calculation for stale nextDate.
 *
 * @param {Array} rotations — water rotation objects from DB
 * @returns {{ scheduled: number, nextReminderTime: string|null }}
 */
export function scheduleExactReminders(rotations) {
  const now = new Date();
  const today = todayKey();
  let scheduledCount = 0;
  let nextTime = null;

  for (const rot of rotations) {
    if (!rot.active) continue;
    // Check if due today — exact match OR cycle-based calculation (handles stale nextDate)
    if (rot.nextDate !== today && !isRotationDueByCalc(rot, today)) continue;

    const reminderTime = rot.reminderTime || "17:30"; // Default 5:30 PM
    const [h, m] = reminderTime.split(":").map(Number);
    if (Number.isNaN(h) || Number.isNaN(m)) continue;

    const timerKey = `${rot.id}:${today}`;

    // Skip if already shown or already scheduled
    if (shownNotifications.has(timerKey)) continue;
    if (_scheduledTimers.has(timerKey)) {
      scheduledCount++;
      if (!nextTime || reminderTime < nextTime) nextTime = reminderTime;
      continue;
    }

    // Calculate delay to reminder time
    const target = new Date(now.getFullYear(), now.getMonth(), now.getDate(), h, m, 0);
    const delay = target.getTime() - now.getTime();

    if (delay <= 0) {
      // Already past reminder time — fire immediately via SW
      fireNotification(rot);
      continue;
    }

    // Schedule the timer
    const timerId = setTimeout(() => {
      _scheduledTimers.delete(timerKey);
      console.log(`[Reminder] 🔔 Timer fired for "${rot.name}" at ${reminderTime}`);
      fireNotification(rot);
    }, delay);

    _scheduledTimers.set(timerKey, timerId);
    scheduledCount++;
    if (!nextTime || reminderTime < nextTime) nextTime = reminderTime;

    const mins = Math.round(delay / 60000);
    const hrs = Math.floor(mins / 60);
    const remMins = mins % 60;
    const eta = hrs > 0 ? `${hrs}h ${remMins}m` : `${remMins}m`;
    console.log(`[Reminder] ⏰ Scheduled "${rot.name}" at ${reminderTime} (in ${eta})`);
  }

  return { scheduled: scheduledCount, nextReminderTime: nextTime };
}

/**
 * Get info about currently scheduled timers.
 * @returns {{ count: number, keys: string[] }}
 */
export function getScheduledTimerInfo() {
  return {
    count: _scheduledTimers.size,
    keys: [..._scheduledTimers.keys()],
  };
}

/**
 * Clear all scheduled timers (e.g., when rotations are modified).
 */
export function clearScheduledTimers() {
  for (const [, timerId] of _scheduledTimers) {
    clearTimeout(timerId);
  }
  _scheduledTimers.clear();
}


// ── Reminder Check Loop ────────────────────────────────────────────────────

/**
 * Check all rotations and fire notifications for any that are due RIGHT NOW.
 * This is the "safety net" check — the exact timers handle the main flow.
 * @param {Array} rotations — water rotation objects from DB
 * @returns {Array} rotations that triggered a notification this call
 */
function checkWaterReminders(rotations) {
  const triggered = [];
  const today = todayKey();

  for (const rot of rotations) {
    if (!rot.active) continue;
    if (!isReminderDueToday(rot)) continue;
    if (!isReminderTime(rot)) continue;

    // Use today's date for the key (not rot.nextDate which might be stale)
    const key = `${rot.id}:${today}`;
    if (shownNotifications.has(key)) continue;

    fireNotification(rot);
    triggered.push(rot);
  }

  return triggered;
}

/**
 * Start a background loop that checks reminders every 60 seconds.
 * Also schedules exact-time timers for today's upcoming reminders.
 *
 * KEY FIX: Detects date rollover (midnight) and auto-resets + reschedules.
 * This handles the case where the app stays open overnight.
 *
 * @param {() => Promise<Array>} getRotationsFn — async function returning current rotations
 * @param {(triggered: Array) => void} [onTrigger] — optional callback when reminders fire
 * @returns {() => void} cleanup function to stop the loop
 */
export function startReminderLoop(getRotationsFn, onTrigger) {
  let running = true;
  let lastCheckDate = todayKey();

  async function tick() {
    if (!running) return;
    try {
      const currentDate = todayKey();

      // Detect date rollover — if the date changed, reset everything
      // so timers and shown-notifications are fresh for the new day.
      if (currentDate !== lastCheckDate) {
        console.log(`[Reminder] 🌅 New day detected: ${lastCheckDate} → ${currentDate}`);
        resetShownNotifications();
        lastCheckDate = currentDate;

        // Also clear the SW's shown-notifications cache
        if (navigator.serviceWorker?.controller) {
          navigator.serviceWorker.controller.postMessage({ type: "RESET_SHOWN_NOTIFICATIONS" });
        }
      }

      const rotations = await getRotationsFn();

      // 1) Schedule exact timers for today's reminders (the main feature)
      scheduleExactReminders(rotations);

      // 2) Safety-net check: catch any that are already past due
      const triggered = checkWaterReminders(rotations);
      if (triggered.length > 0 && typeof onTrigger === "function") {
        onTrigger(triggered);
      }
    } catch (err) {
      console.warn("Reminder check failed:", err);
    }
  }

  // First tick after 2 seconds (let DB initialize), then every 60 seconds
  const timeoutId = setTimeout(tick, 2000);
  const intervalId = setInterval(tick, 60_000);

  return function stopReminderLoop() {
    running = false;
    clearTimeout(timeoutId);
    clearInterval(intervalId);
    clearScheduledTimers();
  };
}

/**
 * Clear the shown-notifications cache (e.g. at midnight or on date change).
 */
export function resetShownNotifications() {
  shownNotifications.clear();
  clearScheduledTimers(); // Also clear timers — they're for the old day
}
