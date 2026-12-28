// ── Water Reminder Push & SMS Server (Cloudflare Worker) ──────────────────
// A lightweight server that sends Web Push notifications and SMS reminders
// for Thanneer Murai (water rotation) schedules.
//
// Endpoints:
//   POST /subscribe    — Register push subscription + rotation schedules
//   POST /unsubscribe  — Remove a user's subscription
//   POST /sync         — Update a user's rotation schedules
//   POST /test-push    — Send immediate test push (with optional message)
//   POST /send-message — Send custom message notification to a user
//   POST /test-sms     — Test SMS flow (admin, requires API_KEY)
//   GET  /remind       — Cron endpoint: check schedules & send pushes + SMS
//   GET  /sms-status   — SMS delivery status & quota (admin, requires API_KEY)
//   GET  /health       — Health check
//
// Security:
//   - /subscribe, /unsubscribe, /sync, /test-push, /send-message — require Bearer API_KEY
//   - /remind — requires Bearer CRON_SECRET
//   - /sms-status — requires Bearer API_KEY
//   - CORS restricted to allowed origins
//   - SMS credentials never exposed to frontend
//   - No public Send SMS endpoint
//
// Storage: Cloudflare KV (PUSH_SUBS namespace)
//   Key: "user:{userId}"  Value: { subscription, rotations, lastPushDate, ... }
//   Key: "sms-state:*"    Value: SMS delivery state (idempotency + tracking)
//   Key: "sms-quota-counters" Value: Quota enforcement counters
//
// Push: Web Push protocol with VAPID (ECDSA P-256 signing, optional payload)
// SMS: CircuitDigest Cloud API (free tier: 15/day, 100/month)
//   SMS is a SEPARATE channel — failures don't affect push, and vice versa.

import {
  createCircuitDigestProvider,
  createFast2SmsProvider,
  createMockProvider,
  validateIndianPhone,
  maskPhone,
  SmsStatus,
} from "./sms-provider.js";

import {
  createSmsService,
  createSmsLogEntry,
  loadRecipients,
} from "./sms-service.js";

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
 * Send a Web Push notification — with optional encrypted payload.
 * If payload is provided, encrypts it using RFC 8291 (aes128gcm).
 * If no payload, sends empty push (just wakes the SW).
 *
 * @param {{ endpoint: string, keys: { p256dh: string, auth: string } }} subscription
 * @param {object} env — Worker env with VAPID_PRIVATE_JWK and VAPID_PUBLIC_KEY
 * @param {string} [payload] — JSON string to send as push payload (optional)
 * @returns {Promise<{ success: boolean, status?: number, error?: string }>}
 */
async function sendWebPush(subscription, env, payload) {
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

  let body = null;
  const headers = {
    Authorization: `vapid t=${jwt}, k=${env.VAPID_PUBLIC_KEY}`,
    TTL: "86400",
    Urgency: "normal",
  };

  if (payload) {
    // Encrypt the payload using Web Push encryption (RFC 8291 aes128gcm)
    try {
      body = await encryptPayload(subscription, payload);
      headers["Content-Type"] = "application/octet-stream";
      headers["Content-Encoding"] = "aes128gcm";
      headers["Content-Length"] = String(body.byteLength);
    } catch (encErr) {
      console.error("[Push] Encryption failed:", encErr.message);
      // Fall back to empty push
      body = null;
    }
  }

  if (!body) {
    headers["Content-Length"] = "0";
  }

  const response = await fetch(endpoint, {
    method: "POST",
    headers,
    body,
  });

  if (response.status === 201) {
    return { success: true, status: 201 };
  }

  if (response.status === 404 || response.status === 410) {
    return { success: false, status: response.status, error: "subscription_expired" };
  }

  const errText = await response.text().catch(() => "");
  return { success: false, status: response.status, error: errText || `HTTP ${response.status}` };
}

// ── Web Push Encryption (RFC 8291 — aes128gcm) ───────────────────────────
// Implements the full encryption pipeline so we can send actual message
// content with push notifications.

/** Decode base64url string to Uint8Array */
function base64urlToBytes(str) {
  const base64 = str.replace(/-/g, "+").replace(/_/g, "/");
  const pad = (4 - (base64.length % 4)) % 4;
  const padded = base64 + "=".repeat(pad);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/** HKDF-SHA256: extract + expand to get derived key material */
async function hkdf(salt, ikm, info, length) {
  // Extract: PRK = HMAC-SHA256(salt, IKM)
  const prkKey = await crypto.subtle.importKey("raw", salt, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const prk = await crypto.subtle.sign("HMAC", prkKey, ikm);

  // Expand: OKM = HMAC-SHA256(PRK, info || 0x01)
  const infoBytes = new Uint8Array(info.byteLength + 1);
  infoBytes.set(new Uint8Array(info), 0);
  infoBytes[info.byteLength] = 1;

  const expandKey = await crypto.subtle.importKey("raw", prk, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const okm = await crypto.subtle.sign("HMAC", expandKey, infoBytes);

  return new Uint8Array(okm).slice(0, length);
}

/** Build the info parameter for HKDF as per RFC 8291 */
function buildInfo(type, clientPublicKey, serverPublicKey) {
  const encoder = new TextEncoder();
  const typeBytes = encoder.encode(`Content-Encoding: ${type}\0`);
  // "P-256" header + null + 2-byte key length prefix + key
  const header = encoder.encode("P-256\0");

  const info = new Uint8Array(
    typeBytes.byteLength +
    header.byteLength +
    2 + clientPublicKey.byteLength +
    2 + serverPublicKey.byteLength
  );

  let offset = 0;
  info.set(typeBytes, offset); offset += typeBytes.byteLength;
  info.set(header, offset); offset += header.byteLength;

  // Client (subscriber) public key
  info[offset++] = 0;
  info[offset++] = clientPublicKey.byteLength;
  info.set(new Uint8Array(clientPublicKey), offset);
  offset += clientPublicKey.byteLength;

  // Server (our ephemeral) public key
  info[offset++] = 0;
  info[offset++] = serverPublicKey.byteLength;
  info.set(new Uint8Array(serverPublicKey), offset);

  return info;
}

/**
 * Encrypt push payload using aes128gcm (RFC 8291).
 *
 * @param {{ keys: { p256dh: string, auth: string } }} subscription
 * @param {string} payloadStr — the message to encrypt
 * @returns {Promise<ArrayBuffer>} — encrypted body ready to POST
 */
async function encryptPayload(subscription, payloadStr) {
  const clientPublicKeyBytes = base64urlToBytes(subscription.keys.p256dh);
  const authSecretBytes = base64urlToBytes(subscription.keys.auth);
  const payloadBytes = new TextEncoder().encode(payloadStr);

  // 1. Import the subscriber's public key
  const clientPublicKey = await crypto.subtle.importKey(
    "raw",
    clientPublicKeyBytes,
    { name: "ECDH", namedCurve: "P-256" },
    true,
    []
  );

  // 2. Generate an ephemeral ECDH key pair (server-side)
  const serverKeyPair = await crypto.subtle.generateKey(
    { name: "ECDH", namedCurve: "P-256" },
    true,
    ["deriveBits"]
  );

  // 3. ECDH shared secret
  const sharedSecret = await crypto.subtle.deriveBits(
    { name: "ECDH", public: clientPublicKey },
    serverKeyPair.privateKey,
    256
  );

  // 4. Export server public key (uncompressed, 65 bytes)
  const serverPublicKeyBytes = await crypto.subtle.exportKey("raw", serverKeyPair.publicKey);

  // 5. Generate 16-byte random salt
  const salt = crypto.getRandomValues(new Uint8Array(16));

  // 6. Derive IKM using auth secret
  const authInfo = new TextEncoder().encode("WebPush: info\0");
  const authInfoFull = new Uint8Array(
    authInfo.byteLength + clientPublicKeyBytes.byteLength + serverPublicKeyBytes.byteLength
  );
  authInfoFull.set(authInfo, 0);
  authInfoFull.set(clientPublicKeyBytes, authInfo.byteLength);
  authInfoFull.set(new Uint8Array(serverPublicKeyBytes), authInfo.byteLength + clientPublicKeyBytes.byteLength);

  const ikm = await hkdf(authSecretBytes, new Uint8Array(sharedSecret), authInfoFull, 32);

  // 7. Derive Content Encryption Key (CEK) and nonce
  const cekInfo = buildInfo("aes128gcm", clientPublicKeyBytes, serverPublicKeyBytes);
  const nonceInfo = buildInfo("nonce", clientPublicKeyBytes, serverPublicKeyBytes);

  const cek = await hkdf(salt, ikm, cekInfo, 16);
  const nonce = await hkdf(salt, ikm, nonceInfo, 12);

  // 8. Pad the plaintext: add a delimiter byte (0x02) + padding
  const paddedPayload = new Uint8Array(payloadBytes.byteLength + 1);
  paddedPayload.set(payloadBytes, 0);
  paddedPayload[payloadBytes.byteLength] = 2; // delimiter

  // 9. AES-128-GCM encrypt
  const aesKey = await crypto.subtle.importKey("raw", cek, { name: "AES-GCM" }, false, ["encrypt"]);
  const encrypted = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv: nonce },
    aesKey,
    paddedPayload
  );

  // 10. Build the aes128gcm header:
  //     salt (16) + rs (4, big-endian uint32) + idlen (1) + keyid (65 = server pubkey)
  const recordSize = paddedPayload.byteLength + 16; // payload + GCM tag (16 bytes)
  const header = new Uint8Array(16 + 4 + 1 + serverPublicKeyBytes.byteLength);
  header.set(salt, 0);
  // Record size (big-endian uint32)
  const rs = new DataView(new ArrayBuffer(4));
  rs.setUint32(0, recordSize, false);
  header.set(new Uint8Array(rs.buffer), 16);
  // Key ID length + key ID (server public key)
  header[20] = serverPublicKeyBytes.byteLength;
  header.set(new Uint8Array(serverPublicKeyBytes), 21);

  // 11. Combine: header + encrypted data
  const result = new Uint8Array(header.byteLength + encrypted.byteLength);
  result.set(header, 0);
  result.set(new Uint8Array(encrypted), header.byteLength);

  return result.buffer;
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
 * Also respects postpone: if the rotation was postponed FROM today
 * (i.e., the user moved it to a later date), skip it even if the
 * cycle math would otherwise match.
 *
 * @param {{ nextDate: string, cycleDays: number, active?: boolean, postponedFromDate?: string }} rotation
 * @param {string} today — "YYYY-MM-DD"
 * @returns {boolean}
 */
function isRotationDueToday(rotation, today) {
  if (rotation.active === false) return false;

  // Skip if this rotation was postponed FROM today.
  // The client sends postponedFromDate when the user postpones a rotation.
  // This prevents SMS/push for the original date after a postpone.
  if (rotation.postponedFromDate === today) {
    console.log(`[Remind] Skipping rotation "${rotation.name}" — postponed from ${today}`);
    return false;
  }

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

  console.log(`[Remind] Push done: ${JSON.stringify(results)}`);

  // ── SMS Notification (independent channel) ─────────────────
  // Runs AFTER push is complete. SMS failures never affect push results.
  // Uses the same rotation eligibility logic — no duplicate Thanneer Murai engine.
  let smsResults = null;
  try {
    // Collect ALL due rotations across all users for SMS
    // (SMS goes to fixed family recipients, not per-user push subscribers)
    const allDueRotations = [];
    let smsCursor = null;
    do {
      const listResult = await env.PUSH_SUBS.list({
        prefix: "user:",
        cursor: smsCursor,
        limit: 100,
      });
      for (const key of listResult.keys) {
        const userData = await env.PUSH_SUBS.get(key.name, { type: "json" });
        if (!userData?.rotations?.length) continue;
        for (const rot of userData.rotations) {
          if (!isRotationDueToday(rot, today)) continue;
          const reminderTime = rot.reminderTime || "17:30";
          if (isTimeInWindow(reminderTime, windowStart, currentTime)) {
            // Avoid duplicate rotation entries
            if (!allDueRotations.some((r) => r.id === rot.id || r.name === rot.name)) {
              allDueRotations.push(rot);
            }
          }
        }
      }
      smsCursor = listResult.list_complete ? null : listResult.cursor;
    } while (smsCursor);

    if (allDueRotations.length > 0) {
      smsResults = await handleSmsReminder(env, allDueRotations, today, currentTime);
    }
  } catch (smsErr) {
    // SMS errors are isolated — log but don't affect the response
    console.error(`[SMS] Error in remind handler: ${smsErr.message}`);
    smsResults = { error: smsErr.message };
  }

  return jsonResponse({
    ...results,
    date: today,
    time: currentTime,
    windowStart,
    sms: smsResults,
  }, 200, request, env);
}

// ── SMS Integration ───────────────────────────────────────────────────────
// Sends Thanneer Murai reminder SMS to authorized family members.
// Runs alongside push notifications — completely independent channels.
//
// Configuration (all via env vars / secrets):
//   SMS_ENABLED       — "true" to enable (default: "false")
//   SMS_DRY_RUN       — "true" for mock mode (default: "true")
//   SMS_PROVIDER      — "circuitdigest" or "mock" (default: "circuitdigest")
//   SMS_REMINDER_TIME — "HH:MM" in IST (default: "17:30")
//   CIRCUITDIGEST_API_KEY    — Provider API key (Worker Secret)
//   CIRCUITDIGEST_TEMPLATE_ID — Template ID (default: "105")
//   SMS_RECIPIENT_SELF       — Phone number for "self" (Worker Secret)
//   SMS_RECIPIENT_FATHER     — Phone number for "father" (Worker Secret)
//   SMS_RECIPIENT_MOTHER     — Phone number for "mother" (Worker Secret)

/**
 * Read SMS configuration from Worker env.
 * Feature flags, provider selection, and operational config.
 *
 * @param {object} env — Worker environment
 * @returns {object} SMS configuration
 */
function getSmsConfig(env) {
  return {
    enabled: env.SMS_ENABLED === "true",
    dryRun: env.SMS_DRY_RUN !== "false", // Default true (safe)
    provider: env.SMS_PROVIDER || "circuitdigest",
    smsReminderTime: env.SMS_REMINDER_TIME || "17:30",
    smsEventTime: env.SMS_EVENT_TIME || "18:00",
    templateId: parseInt(env.CIRCUITDIGEST_TEMPLATE_ID || "105", 10),
  };
}

/**
 * Create the appropriate SMS provider based on configuration.
 *
 * @param {object} config — from getSmsConfig()
 * @param {object} env — Worker environment
 * @returns {object} SMS provider adapter
 */
function createSmsProvider(config, env) {
  if (config.dryRun || config.provider === "mock") {
    return createMockProvider();
  }

  if (config.provider === "fast2sms") {
    if (!env.FAST2SMS_API_KEY) {
      console.error("[SMS] FAST2SMS_API_KEY secret not configured");
      return createMockProvider({ shouldFail: true, failureReason: "Fast2SMS API key not configured" });
    }
    return createFast2SmsProvider({ apiKey: env.FAST2SMS_API_KEY });
  }

  if (config.provider === "circuitdigest") {
    if (!env.CIRCUITDIGEST_API_KEY) {
      console.error("[SMS] CIRCUITDIGEST_API_KEY secret not configured");
      return createMockProvider({ shouldFail: true, failureReason: "CircuitDigest API key not configured" });
    }
    return createCircuitDigestProvider({
      apiKey: env.CIRCUITDIGEST_API_KEY,
      templateId: config.templateId,
    });
  }

  console.warn(`[SMS] Unknown provider "${config.provider}", using mock`);
  return createMockProvider();
}

/**
 * Handle SMS sending for Thanneer Murai reminders.
 * Called from handleRemind() when SMS is enabled and rotations are due.
 *
 * IMPORTANT: This is completely isolated from push notification delivery.
 * SMS failures NEVER affect push, and push failures NEVER affect SMS.
 *
 * @param {object} env — Worker environment
 * @param {Array} dueRotations — rotations due today (from existing push logic)
 * @param {string} today — IST date "YYYY-MM-DD"
 * @param {string} currentTime — IST time "HH:MM"
 * @returns {Promise<object|null>} SMS results or null if disabled/skipped
 */
async function handleSmsReminder(env, dueRotations, today, currentTime) {
  const config = getSmsConfig(env);

  // ── Feature flag check ─────────────────────────────────────
  if (!config.enabled) {
    return null; // SMS disabled — silent skip
  }

  // ── Recipient configuration check ──────────────────────────
  const recipients = loadRecipients(env);
  if (recipients.length === 0) {
    console.warn("[SMS] No recipient phone numbers configured");
    return { skipped: true, reason: "No recipients configured" };
  }

  // ── Create provider and service ────────────────────────────
  const provider = createSmsProvider(config, env);
  const smsService = createSmsService({
    provider,
    kv: env.PUSH_SUBS, // Reuse the same KV namespace (SMS keys have distinct prefix)
    validatePhone: validateIndianPhone,
  });

  // ── Send reminder batch ────────────────────────────────────
  try {
    const results = await smsService.sendReminderBatch({
      today,
      currentTime,
      dueRotations,
      recipients,
      config: {
        smsReminderTime: config.smsReminderTime,
        dryRun: config.dryRun,
      },
    });

    // Structured log (no secrets)
    const logEntry = createSmsLogEntry(results);
    console.log(`[SMS] ${JSON.stringify(logEntry)}`);

    return results;
  } catch (err) {
    // SMS failure must NEVER propagate to affect push notifications
    console.error(`[SMS] Unexpected error: ${err.message}`);
    return { error: err.message };
  }
}

/**
 * GET /sms-status — Admin endpoint showing SMS delivery state and quota.
 * Requires API_KEY auth. Never exposes full phone numbers or API keys.
 */
async function handleSmsStatus(request, env) {
  const config = getSmsConfig(env);
  const recipients = loadRecipients(env);

  // Load quota counters
  let quota = null;
  try {
    quota = await env.PUSH_SUBS.get("sms-quota-counters", { type: "json" });
  } catch { /* KV read failed */ }

  // Load recent delivery states (today only)
  const today = todayIST();
  const deliveryStates = [];
  const prefix = `sms-state:thanneer-murai:${today}`;

  try {
    const list = await env.PUSH_SUBS.list({ prefix, limit: 20 });
    for (const key of list.keys) {
      const state = await env.PUSH_SUBS.get(key.name, { type: "json" });
      if (state) {
        deliveryStates.push({
          key: key.name.replace("sms-state:", ""),
          status: state.status,
          updatedAt: state.updatedAt,
          error: state.error || null,
        });
      }
    }
  } catch { /* KV list failed */ }

  return jsonResponse({
    smsEnabled: config.enabled,
    dryRun: config.dryRun,
    provider: config.provider,
    reminderTime: config.smsReminderTime,
    templateId: config.templateId,
    recipientsConfigured: recipients.map((r) => ({
      id: r.id,
      phone: maskPhone(r.phoneE164),
    })),
    quota: quota || "not_initialized",
    todayDeliveries: deliveryStates,
    todayIST: today,
    timeIST: currentTimeIST(),
  }, 200, request, env);
}

/**
 * POST /test-sms — Send a test SMS to verify the full SMS flow.
 * Requires API_KEY auth. Uses current SMS config (dry-run or live).
 *
 * Body: { rotationName? } — optional rotation name for the test message
 * Default: "Test Thanneer Murai"
 */
async function handleTestSms(request, env) {
  const config = getSmsConfig(env);

  if (!config.enabled) {
    return jsonResponse({ error: "SMS is disabled (SMS_ENABLED=false)" }, 400, request, env);
  }

  let rotationName = "Test Thanneer Murai";
  try {
    const body = await request.json();
    if (body.rotationName) rotationName = body.rotationName;
  } catch { /* No body or invalid JSON — use default */ }

  // Create a fake test rotation
  const testRotation = {
    id: "test-sms-" + Date.now(),
    name: rotationName,
    reminderTime: config.smsReminderTime,
  };

  const today = todayIST();
  const currentTime = currentTimeIST();

  // Load recipients
  const recipients = loadRecipients(env);
  if (recipients.length === 0) {
    return jsonResponse({ error: "No SMS recipients configured" }, 400, request, env);
  }

  // Create provider and service
  const provider = createSmsProvider(config, env);
  const smsService = createSmsService({
    provider,
    kv: env.PUSH_SUBS,
    validatePhone: validateIndianPhone,
  });

  // Send — bypasses time/grace checks by using current time as reminder time
  const results = await smsService.sendReminderBatch({
    today,
    currentTime,
    dueRotations: [testRotation],
    recipients,
    config: {
      smsReminderTime: currentTime, // Force: treat "now" as reminder time
      dryRun: config.dryRun,
    },
  });

  const logEntry = createSmsLogEntry(results);
  console.log(`[TestSMS] ${JSON.stringify(logEntry)}`);

  return jsonResponse({
    test: true,
    rotationName,
    dryRun: config.dryRun,
    ...results,
  }, 200, request, env);
}

/**
 * POST /test-push — Send an immediate test push to a specific user.
 * Optionally include a custom message.
 * Requires API_KEY auth.
 *
 * Body: { userId, message?, title? }
 */
async function handleTestPush(request, env) {
  const body = await request.json();
  const { userId, message, title } = body;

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

  // Build payload with custom message
  const payload = message
    ? JSON.stringify({
        type: "custom",
        title: title || "💬 My Expenses",
        body: message,
        timestamp: new Date().toISOString(),
      })
    : null;

  console.log(`[TestPush] Sending to ${userId}${payload ? " with message" : " (empty)"}`);

  // Return full debug info for troubleshooting
  const endpoint = userData.subscription.endpoint;
  const hasKeys = !!(userData.subscription.keys?.p256dh && userData.subscription.keys?.auth);
  const pushResult = await sendWebPush(userData.subscription, env, payload);

  return jsonResponse({
    ...pushResult,
    debug: {
      endpoint: endpoint.slice(0, 60) + "...",
      endpointDomain: new URL(endpoint).hostname,
      hasP256dh: hasKeys,
      hadPayload: !!payload,
      subscribedAt: userData.subscribedAt,
    },
  }, pushResult.success ? 200 : 500, request, env);
}

/**
 * POST /send-message — Send a custom message push to a user.
 * This is the main message-sending endpoint.
 * Requires API_KEY auth.
 *
 * Body: { userId, title, body, icon?, tag?, actions? }
 */
async function handleSendMessage(request, env) {
  const reqBody = await request.json();
  const { userId, title, body: msgBody, icon, tag, actions, urgency } = reqBody;

  if (!userId || !msgBody) {
    return jsonResponse({ error: "Missing userId or body" }, 400, request, env);
  }

  const userData = await env.PUSH_SUBS.get(`user:${userId}`, { type: "json" });
  if (!userData?.subscription) {
    return jsonResponse({ error: "User not subscribed" }, 404, request, env);
  }

  if (userData.subscriptionExpired) {
    return jsonResponse({ error: "Subscription expired" }, 410, request, env);
  }

  const payload = JSON.stringify({
    type: "message",
    title: title || "📱 My Expenses",
    body: msgBody,
    icon: icon || null,
    tag: tag || `msg-${Date.now()}`,
    actions: actions || null,
    urgency: urgency || "normal",
    timestamp: new Date().toISOString(),
  });

  const pushResult = await sendWebPush(userData.subscription, env, payload);

  if (pushResult.success) {
    console.log(`[SendMessage] ✅ Sent to ${userId}: "${msgBody.slice(0, 50)}"`);
    return jsonResponse({ success: true }, 200, request, env);
  } else {
    console.error(`[SendMessage] ❌ Failed for ${userId}: ${pushResult.error}`);
    return jsonResponse({ success: false, error: pushResult.error }, 500, request, env);
  }
}

/**
 * GET /users — List all subscribed users (admin endpoint, requires API_KEY).
 */
async function handleListUsers(request, env) {
  const users = [];
  let cursor = null;
  do {
    const list = await env.PUSH_SUBS.list({ prefix: "user:", cursor, limit: 100 });
    for (const key of list.keys) {
      const data = await env.PUSH_SUBS.get(key.name, { type: "json" });
      users.push({
        userId: key.name.replace("user:", ""),
        rotations: data?.rotations?.length || 0,
        expired: !!data?.subscriptionExpired,
        subscribedAt: data?.subscribedAt || null,
        updatedAt: data?.updatedAt || null,
      });
    }
    cursor = list.list_complete ? null : list.cursor;
  } while (cursor);

  return jsonResponse({ total: users.length, users }, 200, request, env);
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

      // Admin: list users (requires API key, GET)
      if (pathname === "/users") {
        if (!verifyApiKey(request, env)) {
          return jsonResponse({ error: "Unauthorized" }, 401, request, env);
        }
        return handleListUsers(request, env);
      }

      // Admin: SMS delivery status (requires API key, GET)
      if (pathname === "/sms-status") {
        if (!verifyApiKey(request, env)) {
          return jsonResponse({ error: "Unauthorized" }, 401, request, env);
        }
        return handleSmsStatus(request, env);
      }

      // Admin: Test SMS (requires API key, POST)
      if (pathname === "/test-sms") {
        if (request.method !== "POST") {
          return jsonResponse({ error: "Method not allowed" }, 405, request, env);
        }
        if (!verifyApiKey(request, env)) {
          return jsonResponse({ error: "Unauthorized" }, 401, request, env);
        }
        return handleTestSms(request, env);
      }

      // App endpoints (require API key)
      if (["/subscribe", "/unsubscribe", "/sync", "/test-push", "/send-message"].includes(pathname)) {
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
          case "/send-message":
            return handleSendMessage(request, env);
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
