// ── SMS Notification Service ──────────────────────────────────────────────
// Orchestrates sending Thanneer Murai reminder SMS to authorized recipients.
// Handles duplicate prevention, quota enforcement, and delivery tracking.
//
// Design principles:
//   - Reuses existing rotation eligibility logic (no duplicate Thanneer Murai engine)
//   - SMS failures are isolated from push notifications (and vice versa)
//   - Persistent idempotency via Cloudflare KV (survives restarts/redeploys)
//   - Fail-closed on quota uncertainty
//   - No public endpoints — triggered only by authenticated cron
//
// Security:
//   - Phone numbers stored as Worker Secrets, never logged in full
//   - No public Send SMS endpoint
//   - Recipient allowlist enforced server-side
//   - Template-based content only (no arbitrary message injection)

import { SmsStatus, maskPhone } from "./sms-provider.js";

// ── Constants ────────────────────────────────────────────────────────────

/** KV key prefix for SMS delivery state */
const SMS_STATE_PREFIX = "sms-state:";

/** KV key for SMS quota counters */
const SMS_QUOTA_KEY = "sms-quota-counters";

/** Authorized recipient IDs — only these can receive SMS */
const AUTHORIZED_RECIPIENTS = ["self", "father", "mother"];

/** IST timezone offset: +5:30 = 330 minutes */
const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;

/**
 * Default safety limits (application-level, in addition to provider limits).
 * These are abuse-prevention safeguards, not a replacement for reminder scheduling.
 *
 * Updated for per-rotation SMS: each rotation sends separately to all 3 recipients.
 * With 2-3 rotations possible per day, limits are higher than single-rotation mode.
 */
const QUOTA_LIMITS = Object.freeze({
  maxPerEvent: 3,       // Max 3 SMS per rotation event (one per recipient)
  maxPerDay: 9,         // Max 9 SMS per day (up to 3 rotations × 3 recipients)
  maxPerWeek: 18,       // Max 18 SMS per week
  maxPerMonth: 60,      // Max 60 SMS per month (within provider's 100)
  // Provider limits (CircuitDigest documented free-tier)
  providerMaxPerDay: 15,
  providerMaxPerMonth: 100,
});

/** Grace period: skip SMS if cron fires more than this many minutes late */
const GRACE_PERIOD_MINUTES = 60;

/** Delay between consecutive SMS sends to avoid provider rate-limiting (ms) */
const INTER_SMS_DELAY_MS = 5000;

/** Retry delay when provider returns 429 rate-limited (ms) */
const RATE_LIMIT_RETRY_MS = 15000;

// ── Date Helpers (IST) ───────────────────────────────────────────────────

/**
 * Get current date in IST as "YYYY-MM-DD".
 * @param {Date} [now] — override for testing
 * @returns {string}
 */
function todayIST(now = new Date()) {
  const istMs = now.getTime() + IST_OFFSET_MS;
  return new Date(istMs).toISOString().slice(0, 10);
}

/**
 * Get current time in IST as "HH:MM".
 * @param {Date} [now] — override for testing
 * @returns {string}
 */
function currentTimeIST(now = new Date()) {
  const istMs = now.getTime() + IST_OFFSET_MS;
  return new Date(istMs).toISOString().slice(11, 16);
}

/**
 * Get the ISO week number (Mon=1 start) and year for a given IST date.
 * Used for weekly quota tracking.
 * @param {string} dateStr — "YYYY-MM-DD"
 * @returns {string} "YYYY-Www" (e.g. "2026-W52")
 */
function isoWeekKey(dateStr) {
  const d = new Date(dateStr + "T00:00:00Z");
  // ISO week: Monday is day 1
  const day = d.getUTCDay() || 7; // Sunday=0 → 7
  d.setUTCDate(d.getUTCDate() + 4 - day); // Thursday of this week
  const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
  const weekNum = Math.ceil(((d.getTime() - yearStart.getTime()) / 86400000 + 1) / 7);
  return `${d.getUTCFullYear()}-W${String(weekNum).padStart(2, "0")}`;
}

/**
 * Get the month key for a given IST date.
 * @param {string} dateStr — "YYYY-MM-DD"
 * @returns {string} "YYYY-MM" (e.g. "2026-12")
 */
function monthKey(dateStr) {
  return dateStr.slice(0, 7);
}

/**
 * Convert 24-hour "HH:MM" to 12-hour "hh:MM AM/PM" format.
 * "17:30" → "05:30 PM", "09:00" → "09:00 AM", "00:00" → "12:00 AM"
 * @param {string} time24 — "HH:MM"
 * @returns {string}
 */
function to12HourFormat(time24) {
  const [h, m] = time24.split(":").map(Number);
  const period = h >= 12 ? "PM" : "AM";
  const hour12 = h === 0 ? 12 : h > 12 ? h - 12 : h;
  return `${String(hour12).padStart(2, "0")}:${String(m).padStart(2, "0")} ${period}`;
}

// ── Recipient Configuration ──────────────────────────────────────────────

/**
 * Load the authorized recipient list from Worker Secrets.
 * Returns phone numbers in E.164 format.
 *
 * @param {object} env — Worker environment
 * @returns {Array<{ id: string, phoneE164: string }>}
 */
function loadRecipients(env) {
  const recipients = [];
  const mapping = {
    self: env.SMS_RECIPIENT_SELF,
    father: env.SMS_RECIPIENT_FATHER,
    mother: env.SMS_RECIPIENT_MOTHER,
  };

  for (const [id, phone] of Object.entries(mapping)) {
    if (phone && typeof phone === "string" && phone.trim()) {
      recipients.push({ id, phoneE164: phone.trim() });
    }
  }

  return recipients;
}

/**
 * Validate that all recipients are in the authorized list.
 * Rejects duplicates and invalid entries.
 *
 * @param {Array<{ id: string, phoneE164: string }>} recipients
 * @param {function} validatePhone — phone validation function
 * @returns {{ valid: boolean, recipients?: Array, errors?: string[] }}
 */
function validateRecipients(recipients, validatePhone) {
  const errors = [];
  const validated = [];
  const seenIds = new Set();
  const seenPhones = new Set();

  for (const { id, phoneE164 } of recipients) {
    // Check authorized list
    if (!AUTHORIZED_RECIPIENTS.includes(id)) {
      errors.push(`Unauthorized recipient: ${id}`);
      continue;
    }

    // Check for duplicate IDs
    if (seenIds.has(id)) {
      errors.push(`Duplicate recipient ID: ${id}`);
      continue;
    }

    // Validate phone number
    const result = validatePhone(phoneE164);
    if (!result.valid) {
      errors.push(`Invalid phone for ${id}: ${result.error}`);
      continue;
    }

    // Check for duplicate phone numbers
    if (seenPhones.has(result.e164)) {
      errors.push(`Duplicate phone number for ${id}`);
      continue;
    }

    seenIds.add(id);
    seenPhones.add(result.e164);
    validated.push({ id, phoneE164: result.e164, providerFormat: result.providerFormat });
  }

  return errors.length > 0 ? { valid: false, errors } : { valid: true, recipients: validated };
}

// ── Idempotency (Persistent Dedup via KV) ────────────────────────────────

/**
 * Build a stable idempotency key for a reminder SMS.
 *
 * Format: "thanneer-murai:{date}:{rotationId}:{recipientId}"
 *
 * This key is stable across scheduler retries and restarts because it uses
 * the reminder date (not timestamp) and rotation ID.
 *
 * @param {string} date — "YYYY-MM-DD"
 * @param {string} rotationId
 * @param {string} recipientId
 * @returns {string}
 */
function buildIdempotencyKey(date, rotationId, recipientId) {
  return `thanneer-murai:${date}:${rotationId}:${recipientId}`;
}

/**
 * Check and reserve an idempotency slot atomically.
 * Returns true if this is a new reservation; false if already reserved.
 *
 * Uses KV with TTL for automatic cleanup.
 *
 * NOTE: Cloudflare KV is eventually consistent. In rare cases, concurrent
 * cron executions within the same second could both see "not reserved."
 * This is acceptable for a 3-recipient personal app — the worst case is
 * a duplicate SMS, which is preferable to a missed SMS.
 *
 * @param {object} kv — Cloudflare KV namespace
 * @param {string} key — idempotency key
 * @returns {Promise<{ reserved: boolean, existing?: object }>}
 */
async function reserveIdempotencySlot(kv, key) {
  const kvKey = `${SMS_STATE_PREFIX}${key}`;

  // Check if already exists
  const existing = await kv.get(kvKey, { type: "json" });
  if (existing) {
    return { reserved: false, existing };
  }

  // Reserve the slot
  const state = {
    status: SmsStatus.RESERVED,
    reservedAt: new Date().toISOString(),
  };

  await kv.put(kvKey, JSON.stringify(state), {
    // Auto-expire after 7 days (cleanup)
    expirationTtl: 7 * 24 * 60 * 60,
  });

  return { reserved: true };
}

/**
 * Update the delivery state for an idempotency key.
 *
 * @param {object} kv — Cloudflare KV namespace
 * @param {string} key — idempotency key
 * @param {object} update — fields to merge
 */
async function updateDeliveryState(kv, key, update) {
  const kvKey = `${SMS_STATE_PREFIX}${key}`;

  const existing = await kv.get(kvKey, { type: "json" });
  const state = { ...existing, ...update, updatedAt: new Date().toISOString() };

  await kv.put(kvKey, JSON.stringify(state), {
    expirationTtl: 7 * 24 * 60 * 60,
  });
}

// ── Quota Enforcement ────────────────────────────────────────────────────

/**
 * Load quota counters from KV.
 * @param {object} kv — Cloudflare KV namespace
 * @returns {Promise<object>}
 */
async function loadQuotaCounters(kv) {
  const data = await kv.get(SMS_QUOTA_KEY, { type: "json" });
  return data || { daily: {}, weekly: {}, monthly: {}, events: {} };
}

/**
 * Save quota counters to KV.
 * @param {object} kv — Cloudflare KV namespace
 * @param {object} counters
 */
async function saveQuotaCounters(kv, counters) {
  await kv.put(SMS_QUOTA_KEY, JSON.stringify(counters), {
    // Keep for 90 days (covers monthly lookback)
    expirationTtl: 90 * 24 * 60 * 60,
  });
}

/**
 * Check if sending is allowed under current quota limits.
 * Fail-closed: if quota state can't be read, deny the send.
 *
 * @param {object} counters — current quota counters
 * @param {string} date — today's IST date "YYYY-MM-DD"
 * @param {string} eventKey — the reminder event identifier
 * @returns {{ allowed: boolean, reason?: string }}
 */
function checkQuota(counters, date, eventKey) {
  const week = isoWeekKey(date);
  const month = monthKey(date);

  const dailyCount = counters.daily[date] || 0;
  const weeklyCount = counters.weekly[week] || 0;
  const monthlyCount = counters.monthly[month] || 0;
  const eventCount = counters.events[eventKey] || 0;

  // Check application-level limits
  if (eventCount >= QUOTA_LIMITS.maxPerEvent) {
    return { allowed: false, reason: `Event limit reached (${eventCount}/${QUOTA_LIMITS.maxPerEvent})` };
  }
  if (dailyCount >= QUOTA_LIMITS.maxPerDay) {
    return { allowed: false, reason: `Daily limit reached (${dailyCount}/${QUOTA_LIMITS.maxPerDay})` };
  }
  if (weeklyCount >= QUOTA_LIMITS.maxPerWeek) {
    return { allowed: false, reason: `Weekly limit reached (${weeklyCount}/${QUOTA_LIMITS.maxPerWeek})` };
  }
  if (monthlyCount >= QUOTA_LIMITS.maxPerMonth) {
    return { allowed: false, reason: `Monthly limit reached (${monthlyCount}/${QUOTA_LIMITS.maxPerMonth})` };
  }

  // Check provider limits
  if (dailyCount >= QUOTA_LIMITS.providerMaxPerDay) {
    return { allowed: false, reason: `Provider daily limit (${QUOTA_LIMITS.providerMaxPerDay})` };
  }
  if (monthlyCount >= QUOTA_LIMITS.providerMaxPerMonth) {
    return { allowed: false, reason: `Provider monthly limit (${QUOTA_LIMITS.providerMaxPerMonth})` };
  }

  return { allowed: true };
}

/**
 * Increment quota counters after a send (conservative: count ambiguous as sent).
 *
 * @param {object} counters — current quota counters (mutated in place)
 * @param {string} date — "YYYY-MM-DD"
 * @param {string} eventKey — reminder event identifier
 */
function incrementQuota(counters, date, eventKey) {
  const week = isoWeekKey(date);
  const month = monthKey(date);

  counters.daily[date] = (counters.daily[date] || 0) + 1;
  counters.weekly[week] = (counters.weekly[week] || 0) + 1;
  counters.monthly[month] = (counters.monthly[month] || 0) + 1;
  counters.events[eventKey] = (counters.events[eventKey] || 0) + 1;

  // Cleanup: remove entries older than 7 days / past weeks / past months
  const oldDayThreshold = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000)
    .toISOString().slice(0, 10);
  for (const key of Object.keys(counters.daily)) {
    if (key < oldDayThreshold) delete counters.daily[key];
  }
  // Keep only current and previous week
  for (const key of Object.keys(counters.weekly)) {
    if (key < isoWeekKey(new Date(Date.now() - 14 * 24 * 60 * 60 * 1000)
      .toISOString().slice(0, 10))) {
      delete counters.weekly[key];
    }
  }
  // Keep only current and previous month
  const twoMonthsAgo = monthKey(new Date(Date.now() - 62 * 24 * 60 * 60 * 1000)
    .toISOString().slice(0, 10));
  for (const key of Object.keys(counters.monthly)) {
    if (key < twoMonthsAgo) delete counters.monthly[key];
  }
  // Cleanup event counters older than 7 days
  for (const key of Object.keys(counters.events)) {
    const dateFromKey = key.split(":")[0]; // "YYYY-MM-DD:rotId"
    if (dateFromKey < oldDayThreshold) delete counters.events[key];
  }
}

// ── SMS Notification Service ─────────────────────────────────────────────

/**
 * Create the SMS notification service.
 *
 * @param {object} deps
 * @param {object} deps.provider — SMS provider adapter (CircuitDigest or Mock)
 * @param {object} deps.kv — Cloudflare KV namespace (PUSH_SUBS)
 * @param {function} deps.validatePhone — phone validation function
 * @returns {object} SMS service
 */
export function createSmsService({ provider, kv, validatePhone }) {
  return {
    /**
     * Send Thanneer Murai reminder SMS to all authorized recipients.
     *
     * Called by the cron handler when:
     *  1. SMS_ENABLED=true
     *  2. At least one rotation is due today
     *  3. The current time is within the grace period of 05:30 PM IST
     *
     * @param {object} params
     * @param {string} params.today — IST date "YYYY-MM-DD"
     * @param {string} params.currentTime — IST time "HH:MM"
     * @param {Array} params.dueRotations — rotations due today (from existing logic)
     * @param {Array<{ id: string, phoneE164: string }>} params.recipients — authorized recipients
     * @param {object} params.config — { smsReminderTime, dryRun }
     * @returns {Promise<object>} SMS delivery results
     */
    async sendReminderBatch({ today, currentTime, dueRotations, recipients, config }) {
      const results = {
        date: today,
        time: currentTime,
        provider: provider.name,
        dryRun: config.dryRun || false,
        recipients: [],
        summary: { sent: 0, skipped: 0, failed: 0, duplicate: 0 },
      };

      // ── Pre-flight checks ────────────────────────────────────

      if (!dueRotations || dueRotations.length === 0) {
        results.summary.reason = "No rotations due today";
        return results;
      }

      // Validate recipients
      const recipientValidation = validateRecipients(recipients, validatePhone);
      if (!recipientValidation.valid) {
        results.summary.reason = `Recipient validation failed: ${recipientValidation.errors.join("; ")}`;
        results.summary.failed = recipients.length;
        return results;
      }

      // Grace period check: skip if cron is too late
      const reminderTime = config.smsReminderTime || "17:30";
      const [rh, rm] = reminderTime.split(":").map(Number);
      const [ch, cm] = currentTime.split(":").map(Number);
      const reminderMinutes = rh * 60 + rm;
      const currentMinutes = ch * 60 + cm;
      const lateMinutes = currentMinutes - reminderMinutes;

      if (lateMinutes < 0) {
        // Current time is before reminder time — skip
        results.summary.reason = `Before reminder time (${reminderTime} IST)`;
        return results;
      }
      if (lateMinutes > GRACE_PERIOD_MINUTES) {
        // Too late — don't send outdated reminders
        results.summary.reason = `Past grace period (${lateMinutes}m late, max ${GRACE_PERIOD_MINUTES}m)`;
        return results;
      }

      // Load quota counters
      let quotaCounters;
      try {
        quotaCounters = await loadQuotaCounters(kv);
      } catch (err) {
        // Fail closed: can't verify quota → don't send
        results.summary.reason = `Quota check failed: ${err.message}`;
        results.summary.failed = recipientValidation.recipients.length;
        return results;
      }

      // ── Send per-rotation to each recipient ─────────────────
      // Each rotation gets its own SMS with its specific name.
      // E.g., "கிணத்து சர்வீஸ் தண்ணீர் முறை" and "ரெகுலர் தண்ணீர் முறை"
      // are sent as separate SMS messages.

      for (const rotation of dueRotations) {
        const rotationId = rotation.id || rotation.name || "unknown";
        const rotationName = rotation.name || "Thanneer Murai";
        const eventKey = `${today}:${rotationId}`;

        // Template variables — per rotation
        // Use event time (actual thanneer murai time) for display, not reminder trigger time
        const eventTime = config.smsEventTime || "18:00";
        const templateVariables = {
          rotationName,
          reminderTime: to12HourFormat(eventTime),
        };

        for (let ri = 0; ri < recipientValidation.recipients.length; ri++) {
          const recipient = recipientValidation.recipients[ri];

          // Delay between recipients to avoid provider rate-limiting (429)
          // Skip delay in dry-run and for mock providers (tests)
          const delay = config.interSmsDelay ?? INTER_SMS_DELAY_MS;
          if (ri > 0 && !config.dryRun && delay > 0) {
            await new Promise((resolve) => setTimeout(resolve, delay));
          }

          const recipientResult = {
            id: recipient.id,
            phone: maskPhone(recipient.phoneE164),
            rotation: rotationName,
          };

          try {
            // ── Idempotency check ──────────────────────────────
            const idempotencyKey = buildIdempotencyKey(today, rotationId, recipient.id);
            const { reserved, existing } = await reserveIdempotencySlot(kv, idempotencyKey);

            if (!reserved) {
              recipientResult.status = SmsStatus.SKIPPED;
              recipientResult.reason = `Already sent (${existing?.status || "unknown"})`;
              results.summary.duplicate++;
              results.recipients.push(recipientResult);
              continue;
            }

            // ── Quota check ────────────────────────────────────
            const quotaCheck = checkQuota(quotaCounters, today, eventKey);
            if (!quotaCheck.allowed) {
              recipientResult.status = SmsStatus.SKIPPED;
              recipientResult.reason = quotaCheck.reason;
              results.summary.skipped++;
              // Update state: skipped due to quota
              await updateDeliveryState(kv, idempotencyKey, {
                status: SmsStatus.SKIPPED,
                reason: quotaCheck.reason,
              });
              results.recipients.push(recipientResult);
              continue;
            }

            // ── Dry run check ──────────────────────────────────
            if (config.dryRun) {
              recipientResult.status = "dry_run";
              recipientResult.reason = "Dry run — provider not contacted";
              results.summary.sent++;
              await updateDeliveryState(kv, idempotencyKey, {
                status: "dry_run",
                templateVariables,
              });
              results.recipients.push(recipientResult);
              // Count toward quota even in dry run (conservative)
              incrementQuota(quotaCounters, today, eventKey);
              continue;
            }

            // ── Send via provider (with retry on rate-limit) ────
            let sendResult = await provider.sendReminder({
              recipientId: recipient.id,
              phoneE164: recipient.phoneE164,
              reminderEventId: idempotencyKey,
              templateVariables,
            });

            // Retry once on 429 (rate-limited) after a longer backoff
            if (sendResult.errorCategory === "rate_limited" && sendResult.status === SmsStatus.FAILED) {
              const retryDelay = config.retryDelay ?? RATE_LIMIT_RETRY_MS;
              if (retryDelay > 0) {
                await new Promise((resolve) => setTimeout(resolve, retryDelay));
                sendResult = await provider.sendReminder({
                  recipientId: recipient.id,
                  phoneE164: recipient.phoneE164,
                  reminderEventId: idempotencyKey,
                  templateVariables,
                });
              }
            }

            recipientResult.status = sendResult.status;

            if (sendResult.status === SmsStatus.PROVIDER_ACCEPTED) {
              results.summary.sent++;
              recipientResult.messageId = sendResult.providerResponse?.messageId;
            } else if (sendResult.status === SmsStatus.UNKNOWN_OUTCOME) {
              // Count conservatively as sent (may have been delivered)
              results.summary.sent++;
              recipientResult.reason = sendResult.error;
            } else {
              results.summary.failed++;
              recipientResult.reason = sendResult.error;
              recipientResult.errorCategory = sendResult.errorCategory;
            }

            // ── Update delivery state ──────────────────────────
            await updateDeliveryState(kv, idempotencyKey, {
              status: sendResult.status,
              messageId: sendResult.providerResponse?.messageId,
              error: sendResult.error || null,
            });

            // ── Increment quota (count all non-skipped, including unknown) ──
            if (sendResult.status !== SmsStatus.FAILED) {
              incrementQuota(quotaCounters, today, eventKey);
            }
          } catch (err) {
            recipientResult.status = SmsStatus.FAILED;
            recipientResult.reason = `Unexpected error: ${err.message?.slice(0, 100)}`;
            results.summary.failed++;
          }

          results.recipients.push(recipientResult);
        }
      }

      // ── Save quota counters ──────────────────────────────────
      try {
        await saveQuotaCounters(kv, quotaCounters);
      } catch (err) {
        // Non-fatal: counters will be stale on next run (conservative)
        console.error("[SMS] Failed to save quota counters:", err.message);
      }

      return results;
    },
  };
}

// ── Structured Logging ───────────────────────────────────────────────────

/**
 * Create a structured log entry for an SMS send operation.
 * Never includes secrets, full phone numbers, or message bodies.
 *
 * @param {object} results — from sendReminderBatch
 * @returns {object} sanitized log entry
 */
export function createSmsLogEntry(results) {
  return {
    event: "sms_reminder_batch",
    timestamp: new Date().toISOString(),
    date: results.date,
    time: results.time,
    provider: results.provider,
    dryRun: results.dryRun,
    summary: results.summary,
    recipients: results.recipients.map((r) => ({
      id: r.id,
      phone: r.phone, // Already masked
      rotation: r.rotation || null,
      status: r.status,
      reason: r.reason || null,
    })),
  };
}

// ── Exports (for testing) ────────────────────────────────────────────────
export {
  AUTHORIZED_RECIPIENTS,
  QUOTA_LIMITS,
  GRACE_PERIOD_MINUTES,
  todayIST,
  currentTimeIST,
  isoWeekKey,
  monthKey,
  loadRecipients,
  validateRecipients,
  buildIdempotencyKey,
  checkQuota,
  to12HourFormat,
};
