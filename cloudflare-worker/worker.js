// ── Water Reminder Push Server (Cloudflare Worker) ────────────────────────
// A lightweight Web Push server that sends daily reminder pushes.
//
// Endpoints:
//   POST /subscribe    — Register push subscription + rotation schedules
//   POST /unsubscribe  — Remove a user's subscription
//   POST /sync         — Update a user's rotation schedules
//   POST /test-push    — Send immediate test push to a user (for testing)
//   GET  /remind       — Cron endpoint: check schedules & send pushes
//   GET  /health       — Health check
//
// Security:
//   - /subscribe, /unsubscribe, /sync — require Bearer API_KEY
//   - /remind — requires Bearer CRON_SECRET
//   - CORS restricted to allowed origins
//
// Storage: Cloudflare KV (PUSH_SUBS namespace)
//   Key: "user:{userId}"  Value: { subscription, rotations, lastPushDate, ... }
//
// Push: Web Push protocol with VAPID (ECDSA P-256 signing, no payload)
//   The push just WAKES the SW — the SW checks IndexedDB locally.
//   This avoids Web Push payload encryption complexity while being fully
//   production-ready.

// ── VAPID JWT Helpers ──────────────────────────────────────────────────────

/** Convert ArrayBuffer to base64url string */
function bufToBase64url(buf) {
  const bytes = new Uint8Array(buf);
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

/** Convert string to ArrayBuffer */
function strToBuffer(str) {
  return new TextEncoder().encode(str);
}

/**
 * Create a VAPID-signed JWT for authenticating with the push service.
 *
 * @param {string} audience — Origin of the push endpoint (e.g., "https://fcm.googleapis.com")
 * @param {object} privateKeyJWK — ECDSA P-256 private key in JWK format
 * @param {string} subject — Contact URI (mailto:...)
 * @param {number} [expSeconds=43200] — Token lifetime (default 12 hours)
 * @returns {Promise<string>} Signed JWT
 */
async function createVapidJwt(audience, privateKeyJWK, subject, expSeconds = 43200) {
  const header = { typ: "JWT", alg: "ES256" };
  const payload = {
    aud: audience,
    exp: Math.floor(Date.now() / 1000) + expSeconds,
    sub: subject,
  };

  const headerB64 = bufToBase64url(strToBuffer(JSON.stringify(header)));
  const payloadB64 = bufToBase64url(strToBuffer(JSON.stringify(payload)));
  const unsigned = `${headerB64}.${payloadB64}`;

  // Import the ECDSA private key
  const key = await crypto.subtle.importKey(
    "jwk",
    privateKeyJWK,
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["sign"]
  );

  // Sign with ECDSA P-256 / SHA-256
  const signatureBuffer = await crypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" },
    key,
    strToBuffer(unsigned)
  );

  // Web Crypto returns raw (r || s) format which is what JWT ES256 expects
  const signatureB64 = bufToBase64url(signatureBuffer);

  return `${unsigned}.${signatureB64}`;
}

/**
 * Send a Web Push notification (empty payload — just wakes the SW).
 *
 * @param {{ endpoint: string, keys: { p256dh: string, auth: string } }} subscription
 * @param {object} env — Worker env with VAPID_PRIVATE_JWK and VAPID_PUBLIC_KEY
 * @returns {Promise<{ success: boolean, status?: number, error?: string }>}
 */
async function sendWebPush(subscription, env) {
  const endpoint = subscription.endpoint;
  const audience = new URL(endpoint).origin;

  // Parse the VAPID private key JWK
  let privateKeyJWK;
  try {
    privateKeyJWK =
      typeof env.VAPID_PRIVATE_JWK === "string"
        ? JSON.parse(env.VAPID_PRIVATE_JWK)
        : env.VAPID_PRIVATE_JWK;
  } catch (e) {
    return { success: false, error: "Invalid VAPID_PRIVATE_JWK format" };
  }

  // Create VAPID JWT
  const jwt = await createVapidJwt(
    audience,
    privateKeyJWK,
    "mailto:push@expense-tracker.app"
  );

  // Send empty push (no payload = no encryption needed)
  const response = await fetch(endpoint, {
    method: "POST",
    headers: {
      Authorization: `vapid t=${jwt}, k=${env.VAPID_PUBLIC_KEY}`,
      TTL: "86400", // 24 hours — push service retries for a day
      "Content-Length": "0",
      Urgency: "normal",
    },
  });

  if (response.status === 201) {
    return { success: true, status: 201 };
  }

  // Handle specific error codes
  if (response.status === 404 || response.status === 410) {
    // Subscription expired or unsubscribed — should be cleaned up
    return { success: false, status: response.status, error: "subscription_expired" };
  }

  const errText = await response.text().catch(() => "");
  return { success: false, status: response.status, error: errText || `HTTP ${response.status}` };
}

// ── Date Helpers ───────────────────────────────────────────────────────────

/**
 * Get today's date key in IST (India Standard Time, UTC+5:30).
 * @returns {string} "YYYY-MM-DD"
 */
function todayIST() {
  const now = new Date();
  // IST = UTC + 5:30
  const istMs = now.getTime() + (5.5 * 60 * 60 * 1000);
  const ist = new Date(istMs);
  return ist.toISOString().slice(0, 10);
}

/**
 * Get current time in IST as "HH:MM".
 * @returns {string}
 */
function currentTimeIST() {
  const now = new Date();
  const istMs = now.getTime() + (5.5 * 60 * 60 * 1000);
  const ist = new Date(istMs);
  return ist.toISOString().slice(11, 16);
}

/**
 * Get IST time N hours ago as "HH:MM".
 * Used to define the time-window for each cron run.
 * @param {number} hours
 * @returns {string}
 */
function subtractHoursIST(hours) {
  const now = new Date();
  const istMs = now.getTime() + (5.5 * 60 * 60 * 1000) - (hours * 60 * 60 * 1000);
  const ist = new Date(istMs);
  return ist.toISOString().slice(11, 16);
}

/**
 * Check if a time "HH:MM" falls within a window [start, end].
 * Handles midnight wraparound (e.g., start="23:30", end="02:30").
 *
 * @param {string} time — "HH:MM" to check
 * @param {string} start — window start "HH:MM"
 * @param {string} end — window end "HH:MM"
 * @returns {boolean}
 */
function isTimeInWindow(time, start, end) {
  if (start <= end) {
    // Normal window: e.g., ["14:30", "17:30"]
    return time >= start && time <= end;
  }
  // Midnight wraparound: e.g., ["23:30", "02:30"]
  // Time is in window if it's >= start OR <= end
  return time >= start || time <= end;
}

/**
 * Check if a rotation is due today based on its anchor date and cycle.
 * Works even if the user hasn't opened the app for weeks.
 *
 * @param {{ nextDate: string, cycleDays: number, active?: boolean }} rotation
 * @param {string} today — "YYYY-MM-DD"
 * @returns {boolean}
 */
function isRotationDueToday(rotation, today) {
  if (rotation.active === false) return false;

  const anchor = new Date(rotation.nextDate + "T00:00:00Z");
  const todayDate = new Date(today + "T00:00:00Z");

  const diffMs = todayDate.getTime() - anchor.getTime();
  const diffDays = Math.round(diffMs / 86400000);

  // If the diff is negative, today is before the first occurrence
  if (diffDays < 0) return false;

  // Check if today falls exactly on a cycle boundary
  return diffDays % rotation.cycleDays === 0;
}

// ── CORS ───────────────────────────────────────────────────────────────────

const CORS_HEADERS = {
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
  "Access-Control-Max-Age": "86400",
};

function corsHeaders(request, env) {
  const origin = request.headers.get("Origin") || "";
  const allowed = (env.ALLOWED_ORIGINS || "").split(",").map((s) => s.trim());

  // Also allow localhost for development
  const isAllowed =
    allowed.includes(origin) ||
    origin.startsWith("http://localhost:") ||
    origin.startsWith("http://127.0.0.1:");

  return {
    ...CORS_HEADERS,
    "Access-Control-Allow-Origin": isAllowed ? origin : allowed[0] || "*",
  };
}

function jsonResponse(data, status = 200, request = null, env = {}) {
  const headers = {
    "Content-Type": "application/json",
    ...(request ? corsHeaders(request, env) : {}),
  };
  return new Response(JSON.stringify(data), { status, headers });
}

// ── Route Handlers ─────────────────────────────────────────────────────────

/**
 * POST /subscribe — Register push subscription and schedule.
 */
async function handleSubscribe(request, env) {
  const body = await request.json();
  const { userId, subscription, rotations } = body;

  if (!userId || !subscription?.endpoint) {
    return jsonResponse({ error: "Missing userId or subscription" }, 400, request, env);
  }

  // Validate subscription has required keys
  if (!subscription.keys?.p256dh || !subscription.keys?.auth) {
    return jsonResponse({ error: "Invalid push subscription (missing keys)" }, 400, request, env);
  }

  // Read existing data to preserve lastPushDates history
  const existing = await env.PUSH_SUBS.get(`user:${userId}`, { type: "json" });

  // Store in KV — clear expired flag on re-subscribe
  const data = {
    subscription,
    rotations: rotations || [],
    subscribedAt: existing?.subscribedAt || new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    lastPushDate: existing?.lastPushDate || null,
    lastPushDates: existing?.lastPushDates || {},
    subscriptionExpired: false, // Clear expired flag on re-subscribe
  };

  await env.PUSH_SUBS.put(`user:${userId}`, JSON.stringify(data), {
    // Auto-expire after 90 days if not refreshed
    expirationTtl: 90 * 24 * 60 * 60,
  });

  console.log(`[Subscribe] User ${userId} registered (${rotations?.length || 0} rotations)`);
  return jsonResponse({ success: true, userId }, 201, request, env);
}

/**
 * POST /unsubscribe — Remove a user's subscription.
 */
async function handleUnsubscribe(request, env) {
  const body = await request.json();
  const { userId } = body;

  if (!userId) {
    return jsonResponse({ error: "Missing userId" }, 400, request, env);
  }

  await env.PUSH_SUBS.delete(`user:${userId}`);
  console.log(`[Unsubscribe] User ${userId} removed`);
  return jsonResponse({ success: true }, 200, request, env);
}

/**
 * POST /sync — Update a user's rotation schedules.
 */
async function handleSync(request, env) {
  const body = await request.json();
  const { userId, rotations } = body;

  if (!userId) {
    return jsonResponse({ error: "Missing userId" }, 400, request, env);
  }

  // Read existing data
  const existing = await env.PUSH_SUBS.get(`user:${userId}`, { type: "json" });
  if (!existing) {
    return jsonResponse({ error: "User not subscribed" }, 404, request, env);
  }

  // Update rotations
  existing.rotations = rotations || [];
  existing.updatedAt = new Date().toISOString();

  await env.PUSH_SUBS.put(`user:${userId}`, JSON.stringify(existing), {
    expirationTtl: 90 * 24 * 60 * 60,
  });

  console.log(`[Sync] User ${userId} schedule updated (${rotations?.length || 0} rotations)`);
  return jsonResponse({ success: true }, 200, request, env);
}

/**
 * GET /remind — Cron endpoint. Check all users, send push to those with turns today.
 *
 * KEY FIX: Uses per-rotation dedup (not per-user). The cron runs every 3 hours,
 * and each run only pushes for rotations whose reminderTime falls within the
 * window [currentTime - 3h, currentTime]. This ensures each rotation fires
 * its notification at the correct time, and multiple rotations with different
 * times each get their own push.
 */
async function handleRemind(request, env) {
  const today = todayIST();
  const currentTime = currentTimeIST();
  console.log(`[Remind] Running for ${today} at ${currentTime} IST`);

  // Calculate the time-window start (3 hours ago) for this cron run.
  // Only send push for reminders whose time falls in this window.
  const windowStart = subtractHoursIST(3);

  // List all user subscriptions from KV
  let cursor = null;
  const results = { sent: 0, skipped: 0, errors: 0, expired: 0, total: 0 };

  do {
    const listResult = await env.PUSH_SUBS.list({
      prefix: "user:",
      cursor,
      limit: 100,
    });

    for (const key of listResult.keys) {
      results.total++;

      const userData = await env.PUSH_SUBS.get(key.name, { type: "json" });
      if (!userData?.subscription || !userData?.rotations?.length) {
        results.skipped++;
        continue;
      }

      // Skip expired subscriptions (marked by previous failed push)
      if (userData.subscriptionExpired) {
        results.skipped++;
        continue;
      }

      // Per-rotation dedup: only push for rotations not already pushed today
      const pushedRotations = userData.lastPushDates || {};
      const dueRotations = userData.rotations.filter((rot) => {
        if (!isRotationDueToday(rot, today)) return false;

        const rotKey = rot.id || rot.name;
        if (pushedRotations[rotKey] === today) return false; // Already pushed

        const reminderTime = rot.reminderTime || "17:30";
        // Check if reminder time falls in the cron's 3-hour window.
        // Handle midnight wraparound: when windowStart > currentTime
        // (e.g., window ["23:30", "02:30"]), use OR instead of AND.
        return isTimeInWindow(reminderTime, windowStart, currentTime);
      });

      if (dueRotations.length === 0) {
        results.skipped++;
        continue;
      }

      // Send Web Push!
      const pushResult = await sendWebPush(userData.subscription, env);

      if (pushResult.success) {
        results.sent++;

        // Mark each due rotation as pushed today (per-rotation dedup)
        for (const rot of dueRotations) {
          const rotKey = rot.id || rot.name;
          pushedRotations[rotKey] = today;
        }
        // Clean old entries: remove any keys not for today
        for (const k of Object.keys(pushedRotations)) {
          if (pushedRotations[k] !== today) delete pushedRotations[k];
        }
        userData.lastPushDates = pushedRotations;
        // Keep legacy field for backwards compat
        userData.lastPushDate = today;

        await env.PUSH_SUBS.put(key.name, JSON.stringify(userData), {
          expirationTtl: 90 * 24 * 60 * 60,
        });
      } else if (pushResult.error === "subscription_expired") {
        results.expired++;
        // DON'T delete — mark as expired so the app can detect and re-subscribe
        userData.subscriptionExpired = true;
        userData.expiredAt = new Date().toISOString();
        await env.PUSH_SUBS.put(key.name, JSON.stringify(userData), {
          expirationTtl: 90 * 24 * 60 * 60,
        });
        console.log(`[Remind] Subscription expired for ${key.name} — marked (not deleted)`);
      } else {
        results.errors++;
        console.error(`[Remind] Push failed for ${key.name}: ${pushResult.error}`);
      }
    }

    cursor = listResult.list_complete ? null : listResult.cursor;
  } while (cursor);

  console.log(`[Remind] Done: ${JSON.stringify(results)}`);
  return jsonResponse({ ...results, date: today, time: currentTime, windowStart }, 200, request, env);
}

/**
 * POST /test-push — Send an immediate test push to a specific user.
 * Useful for verifying the push pipeline end-to-end.
 * Requires API_KEY auth.
 */
async function handleTestPush(request, env) {
  const body = await request.json();
  const { userId } = body;

  if (!userId) {
    return jsonResponse({ error: "Missing userId" }, 400, request, env);
  }

  const userData = await env.PUSH_SUBS.get(`user:${userId}`, { type: "json" });
  if (!userData?.subscription) {
    return jsonResponse({ error: "User not subscribed or no subscription found" }, 404, request, env);
  }

  if (userData.subscriptionExpired) {
    return jsonResponse({ error: "Subscription is expired — re-open the app to re-subscribe" }, 410, request, env);
  }

  console.log(`[TestPush] Sending test push to ${userId}`);
  const pushResult = await sendWebPush(userData.subscription, env);

  if (pushResult.success) {
    return jsonResponse({ success: true, message: "Test push sent! Check your phone 📱" }, 200, request, env);
  } else {
    return jsonResponse({ success: false, error: pushResult.error }, 500, request, env);
  }
}

/**
 * GET /health — Health check endpoint.
 */
function handleHealth(request, env) {
  return jsonResponse(
    {
      status: "ok",
      timestamp: new Date().toISOString(),
      todayIST: todayIST(),
      timeIST: currentTimeIST(),
    },
    200,
    request,
    env
  );
}

// ── Auth Middleware ─────────────────────────────────────────────────────────

function verifyApiKey(request, env) {
  const auth = request.headers.get("Authorization") || "";
  const token = auth.startsWith("Bearer ") ? auth.slice(7) : "";
  return token === env.API_KEY;
}

function verifyCronSecret(request, env) {
  // Check Authorization header
  const auth = request.headers.get("Authorization") || "";
  const token = auth.startsWith("Bearer ") ? auth.slice(7) : "";
  if (token === env.CRON_SECRET) return true;

  // Also check query param (some cron services can only set URL params)
  const url = new URL(request.url);
  return url.searchParams.get("secret") === env.CRON_SECRET;
}

// ── Main Router ────────────────────────────────────────────────────────────

export default {
  async fetch(request, env, _ctx) {
    const url = new URL(request.url);
    const { pathname } = url;

    // Handle CORS preflight
    if (request.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: corsHeaders(request, env),
      });
    }

    try {
      // Health check (no auth needed)
      if (pathname === "/health") {
        return handleHealth(request, env);
      }

      // App endpoints (require API key)
      if (["/subscribe", "/unsubscribe", "/sync", "/test-push"].includes(pathname)) {
        if (request.method !== "POST") {
          return jsonResponse({ error: "Method not allowed" }, 405, request, env);
        }
        if (!verifyApiKey(request, env)) {
          return jsonResponse({ error: "Unauthorized" }, 401, request, env);
        }
        switch (pathname) {
          case "/subscribe":
            return handleSubscribe(request, env);
          case "/unsubscribe":
            return handleUnsubscribe(request, env);
          case "/sync":
            return handleSync(request, env);
          case "/test-push":
            return handleTestPush(request, env);
        }
      }

      // Cron endpoint (requires cron secret)
      if (pathname === "/remind") {
        if (!verifyCronSecret(request, env)) {
          return jsonResponse({ error: "Unauthorized" }, 401, request, env);
        }
        return handleRemind(request, env);
      }

      return jsonResponse({ error: "Not found" }, 404, request, env);
    } catch (err) {
      console.error("Worker error:", err);
      return jsonResponse(
        { error: "Internal server error", message: err.message },
        500,
        request,
        env
      );
    }
  },

  // Cloudflare Cron Trigger support (optional — alternative to cron-job.org)
  // If you set up a cron trigger in wrangler.toml, this runs automatically.
  async scheduled(event, env, _ctx) {
    console.log(`[Cron] Triggered at ${event.scheduledTime}`);

    // Create a fake request for the remind handler
    const request = new Request("https://worker/remind", {
      headers: { Authorization: `Bearer ${env.CRON_SECRET}` },
    });

    await handleRemind(request, env);
  },
};
