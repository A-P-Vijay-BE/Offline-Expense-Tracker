// ── SMS Provider Adapters ─────────────────────────────────────────────────
// Lightweight adapters for SMS delivery providers.
// Implements the provider abstraction so the SMS service doesn't
// couple directly to any single provider's internals.
//
// Supported providers:
//   1. Fast2SMS (RECOMMENDED) — Indian SMS gateway, Quick SMS route
//      - ₹50 free credits on signup (~200 SMS, no expiry)
//      - No DLT registration, no OTP verification
//      - Custom message text, multiple recipients
//      - Docs: https://docs.fast2sms.com
//
//   2. CircuitDigest Cloud — IoT-focused SMS API
//      - 15 SMS/day, 100 SMS/month free
//      - Template-based, OTP verification required
//      - Docs: https://www.circuitdigest.cloud/sms/
//
// Security:
//   - API keys stored as Cloudflare Worker Secrets
//   - HTTPS only, hostnames pinned per provider
//   - No secrets logged, no full phone numbers logged

// ── Constants ────────────────────────────────────────────────────────────

/** Verified CircuitDigest API endpoint */
const API_BASE_URL = "https://www.circuitdigest.cloud";

/** Request timeout in milliseconds */
const REQUEST_TIMEOUT_MS = 15_000;

/** Maximum allowed length for template variables (CircuitDigest: 30 alphanumeric chars) */
const MAX_VAR_LENGTH = 30;

/** Allowed hostname for outbound requests (SSRF prevention) */
const ALLOWED_HOSTNAME = "www.circuitdigest.cloud";

// ── Error Classification ─────────────────────────────────────────────────

/**
 * SMS delivery outcome states.
 * @readonly
 * @enum {string}
 */
export const SmsStatus = Object.freeze({
  PENDING: "pending",
  RESERVED: "reserved",
  PROVIDER_ACCEPTED: "provider_accepted",
  CONFIRMED_DELIVERED: "confirmed_delivered",
  FAILED: "failed",
  UNKNOWN_OUTCOME: "unknown_outcome",
  SKIPPED: "skipped",
});

/**
 * Classify a provider error for safe retry decisions.
 * @param {number} httpStatus
 * @param {string} [errorMessage]
 * @returns {{ retryable: boolean, category: string }}
 */
function classifyError(httpStatus, errorMessage = "") {
  if (httpStatus === 401 || httpStatus === 403) {
    return { retryable: false, category: "auth_failure" };
  }
  if (httpStatus === 429) {
    return { retryable: true, category: "rate_limited" };
  }
  if (httpStatus === 400) {
    return { retryable: false, category: "bad_request" };
  }
  if (httpStatus >= 500 && httpStatus < 600) {
    return { retryable: true, category: "provider_error" };
  }
  if (errorMessage.includes("timeout") || errorMessage.includes("network")) {
    return { retryable: true, category: "network_error" };
  }
  return { retryable: false, category: "unknown" };
}

// ── Input Validation ─────────────────────────────────────────────────────

/**
 * Validate and normalize an Indian phone number to E.164 format.
 * Accepts: "9876543210", "09876543210", "+919876543210", "919876543210"
 * Returns: "+919876543210"
 *
 * @param {string} phone — raw phone number input
 * @returns {{ valid: boolean, e164?: string, providerFormat?: string, error?: string }}
 */
export function validateIndianPhone(phone) {
  if (!phone || typeof phone !== "string") {
    return { valid: false, error: "Phone number is required" };
  }

  // Strip whitespace, dashes, dots, parentheses
  const cleaned = phone.replace(/[\s\-\.\(\)]/g, "");

  // Extract the 10-digit number
  let digits;
  if (/^\+91\d{10}$/.test(cleaned)) {
    digits = cleaned.slice(3);
  } else if (/^91\d{10}$/.test(cleaned)) {
    digits = cleaned.slice(2);
  } else if (/^0\d{10}$/.test(cleaned)) {
    digits = cleaned.slice(1);
  } else if (/^\d{10}$/.test(cleaned)) {
    digits = cleaned;
  } else {
    return { valid: false, error: "Invalid Indian phone number format" };
  }

  // Indian mobile numbers start with 6-9
  if (!/^[6-9]/.test(digits)) {
    return { valid: false, error: "Indian mobile numbers must start with 6-9" };
  }

  return {
    valid: true,
    e164: `+91${digits}`,
    // CircuitDigest format: "91XXXXXXXXXX" (without +)
    providerFormat: `91${digits}`,
  };
}

/**
 * Validate template variable content.
 * Supports Unicode (Tamil, etc.). Strips control characters only.
 *
 * @param {string} value
 * @param {string} name — variable name for error messages
 * @param {number} [maxLen] — override max length (default: MAX_VAR_LENGTH)
 * @returns {{ valid: boolean, sanitized?: string, error?: string }}
 */
function validateTemplateVar(value, name, maxLen = MAX_VAR_LENGTH) {
  if (!value || typeof value !== "string") {
    return { valid: false, error: `Template variable ${name} is required` };
  }

  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return { valid: false, error: `Template variable ${name} cannot be empty` };
  }
  if (trimmed.length > maxLen) {
    return { valid: false, error: `Template variable ${name} exceeds ${maxLen} characters` };
  }

  // Strip control characters (keep printable ASCII + Unicode including Tamil)
  const sanitized = trimmed.replace(/[\x00-\x1F\x7F]/g, "");
  if (sanitized.length === 0) {
    return { valid: false, error: `Template variable ${name} contains only control characters` };
  }

  return { valid: true, sanitized };
}

// ── CircuitDigest SMS Provider ───────────────────────────────────────────

/**
 * CircuitDigest Cloud SMS provider adapter.
 *
 * @param {object} config
 * @param {string} config.apiKey — CircuitDigest API key (from Worker Secret)
 * @param {number} [config.templateId=105] — Pre-approved template ID
 * @param {number} [config.timeoutMs=15000] — Request timeout
 */
export function createCircuitDigestProvider(config) {
  const { apiKey, templateId = 105, timeoutMs = REQUEST_TIMEOUT_MS } = config;

  if (!apiKey) {
    throw new Error("CircuitDigest API key is required");
  }

  return {
    name: "circuitdigest",

    /**
     * Send a reminder SMS using the pre-approved template.
     * Template 105: "Your {var1} is currently at {var2}."
     *
     * @param {object} params
     * @param {string} params.recipientId — Internal ID ("self", "father", "mother")
     * @param {string} params.phoneE164 — E.164 phone number
     * @param {string} params.reminderEventId — Dedup key
     * @param {object} params.templateVariables — { rotationName, reminderTime }
     * @returns {Promise<{ status: string, providerResponse?: object, error?: string, errorCategory?: string }>}
     */
    async sendReminder({ recipientId, phoneE164, reminderEventId, templateVariables }) {
      // Validate phone
      const phoneResult = validateIndianPhone(phoneE164);
      if (!phoneResult.valid) {
        return { status: SmsStatus.FAILED, error: phoneResult.error, errorCategory: "validation" };
      }

      // Map rotationName → var1, reminderTime → var2 for Template 105
      // NOTE: CircuitDigest templates only support ASCII characters.
      // Rotation names must be stored in English/Tanglish (not Tamil script)
      // to display correctly in SMS. Tamil script renders as "???????".
      const var1Value = templateVariables.rotationName || "Thanneer Murai";
      const var2Value = templateVariables.reminderTime || "05:30 PM";

      // Validate template variables
      const var1Result = validateTemplateVar(var1Value, "var1");
      if (!var1Result.valid) {
        return { status: SmsStatus.FAILED, error: var1Result.error, errorCategory: "validation" };
      }
      const var2Result = validateTemplateVar(var2Value, "var2");
      if (!var2Result.valid) {
        return { status: SmsStatus.FAILED, error: var2Result.error, errorCategory: "validation" };
      }

      // Build request body per documented API contract
      const requestBody = {
        mobiles: phoneResult.providerFormat,
        var1: var1Result.sanitized,
        var2: var2Result.sanitized,
      };

      // Construct the endpoint URL with template ID
      const endpoint = `${API_BASE_URL}/api/v1/send_sms?ID=${templateId}`;

      // Verify the URL hostname hasn't been tampered with
      const parsedUrl = new URL(endpoint);
      if (parsedUrl.hostname !== ALLOWED_HOSTNAME) {
        return { status: SmsStatus.FAILED, error: "Invalid provider hostname", errorCategory: "security" };
      }
      if (parsedUrl.protocol !== "https:") {
        return { status: SmsStatus.FAILED, error: "HTTPS required", errorCategory: "security" };
      }

      // Send the request with timeout
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), timeoutMs);

      try {
        const response = await fetch(endpoint, {
          method: "POST",
          headers: {
            "Authorization": apiKey,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(requestBody),
          signal: controller.signal,
          redirect: "manual", // Don't follow redirects (credential exposure prevention)
        });

        clearTimeout(timeoutId);

        // Reject redirects — provider should never redirect API calls
        if (response.status >= 300 && response.status < 400) {
          return {
            status: SmsStatus.FAILED,
            error: "Provider returned unexpected redirect",
            errorCategory: "security",
          };
        }

        // Parse response (safely)
        let responseData = null;
        try {
          const responseText = await response.text();
          // Don't log the full response (may contain sensitive data)
          if (responseText) {
            responseData = JSON.parse(responseText);
          }
        } catch {
          // Response isn't JSON — that's OK
        }

        if (response.ok) {
          // CircuitDigest returns: { status: "success"|"error", message: "...", details?: {...} }
          // HTTP 200 + status:"success" = provider accepted.
          // HTTP 200 alone does NOT confirm carrier delivery (details.delivery_status may be "pending").
          const isSuccess = responseData?.status === "success";

          if (isSuccess) {
            return {
              status: SmsStatus.PROVIDER_ACCEPTED,
              providerResponse: {
                httpStatus: response.status,
                success: true,
                messageId: responseData?.details?.template_id || null,
                deliveryStatus: responseData?.details?.delivery_status || "unknown",
              },
            };
          }

          // HTTP 200 but status:"error" (provider-level rejection)
          return {
            status: SmsStatus.FAILED,
            error: `Provider rejected: ${sanitizeErrorMessage(responseData?.message || "Unknown error")}`,
            errorCategory: "bad_request",
            retryable: false,
            providerResponse: { httpStatus: response.status, providerCode: responseData?.code },
          };
        }

        // HTTP error response
        const { retryable, category } = classifyError(
          responseData?.code || response.status,
          responseData?.message || ""
        );

        return {
          status: SmsStatus.FAILED,
          error: `HTTP ${response.status}: ${sanitizeErrorMessage(responseData?.message || "Unknown error")}`,
          errorCategory: category,
          retryable,
          providerResponse: { httpStatus: response.status, providerCode: responseData?.code },
        };
      } catch (err) {
        clearTimeout(timeoutId);

        // Network/timeout error — outcome is UNKNOWN (request may have reached provider)
        if (err.name === "AbortError") {
          return {
            status: SmsStatus.UNKNOWN_OUTCOME,
            error: "Request timed out — delivery status unknown",
            errorCategory: "timeout",
            retryable: false, // Don't retry timeouts — may cause duplicate
          };
        }

        return {
          status: SmsStatus.UNKNOWN_OUTCOME,
          error: `Network error: ${sanitizeErrorMessage(err.message)}`,
          errorCategory: "network_error",
          retryable: false, // Don't retry — may cause duplicate
        };
      }
    },
  };
}

// ── Fast2SMS Provider ────────────────────────────────────────────────────
// Indian SMS gateway — Quick SMS route (no DLT registration needed).
// Free: ₹50 credits on signup (~200 SMS). After that: ₹0.25/SMS.
//
// API: GET https://www.fast2sms.com/dev/bulkV2
//   ?route=q&message=TEXT&numbers=PHONE1,PHONE2
//   Header: Authorization: API_KEY
//
// Response: { return: true, request_id: "...", message: "..." }

/** Fast2SMS API hostname (SSRF prevention) */
const FAST2SMS_HOSTNAME = "www.fast2sms.com";

/** Maximum message length for Quick SMS */
const FAST2SMS_MAX_MESSAGE_LENGTH = 160;

/**
 * Fast2SMS Quick SMS provider adapter.
 *
 * @param {object} config
 * @param {string} config.apiKey — Fast2SMS API key (from Worker Secret)
 * @param {number} [config.timeoutMs=15000] — Request timeout
 */
export function createFast2SmsProvider(config) {
  const { apiKey, timeoutMs = REQUEST_TIMEOUT_MS } = config;

  if (!apiKey) {
    throw new Error("Fast2SMS API key is required");
  }

  return {
    name: "fast2sms",

    /**
     * Send a reminder SMS via Fast2SMS Quick SMS route.
     * Supports custom free-text messages including Tamil Unicode.
     *
     * @param {object} params
     * @param {string} params.recipientId — Internal ID ("self", "father", "mother")
     * @param {string} params.phoneE164 — E.164 phone number
     * @param {string} params.reminderEventId — Dedup key
     * @param {object} params.templateVariables — { rotationName, reminderTime }
     * @returns {Promise<{ status: string, providerResponse?: object, error?: string, errorCategory?: string }>}
     */
    async sendReminder({ recipientId, phoneE164, reminderEventId, templateVariables }) {
      // Validate phone
      const phoneResult = validateIndianPhone(phoneE164);
      if (!phoneResult.valid) {
        return { status: SmsStatus.FAILED, error: phoneResult.error, errorCategory: "validation" };
      }

      // Build Tamil message with rotation name
      // Fast2SMS supports custom messages — no template restriction!
      const rotationName = templateVariables.rotationName || "Thanneer Murai";
      const message = `இன்று இரவு நமது ${rotationName}`;

      if (message.length > FAST2SMS_MAX_MESSAGE_LENGTH) {
        return {
          status: SmsStatus.FAILED,
          error: `Message too long (${message.length}/${FAST2SMS_MAX_MESSAGE_LENGTH})`,
          errorCategory: "validation",
        };
      }

      // Fast2SMS uses 10-digit format (no country code prefix)
      // Extract from E.164: "+919876543210" → "9876543210"
      const phoneDigits = phoneResult.e164.replace("+91", "");

      // Build the GET URL with query parameters
      const params = new URLSearchParams({
        route: "q",
        message: message,
        numbers: phoneDigits,
      });

      const endpoint = `https://${FAST2SMS_HOSTNAME}/dev/bulkV2?${params.toString()}`;

      // Verify hostname (SSRF prevention)
      const parsedUrl = new URL(endpoint);
      if (parsedUrl.hostname !== FAST2SMS_HOSTNAME) {
        return { status: SmsStatus.FAILED, error: "Invalid provider hostname", errorCategory: "security" };
      }
      if (parsedUrl.protocol !== "https:") {
        return { status: SmsStatus.FAILED, error: "HTTPS required", errorCategory: "security" };
      }

      // Send the request with timeout
      const controller = new AbortController();
      const timeoutHandle = setTimeout(() => controller.abort(), timeoutMs);

      try {
        const response = await fetch(endpoint, {
          method: "GET",
          headers: {
            "Authorization": apiKey,
          },
          signal: controller.signal,
          redirect: "manual",
        });

        clearTimeout(timeoutHandle);

        // Reject redirects
        if (response.status >= 300 && response.status < 400) {
          return {
            status: SmsStatus.FAILED,
            error: "Provider returned unexpected redirect",
            errorCategory: "security",
          };
        }

        // Parse response
        let responseData = null;
        try {
          const responseText = await response.text();
          if (responseText) {
            responseData = JSON.parse(responseText);
          }
        } catch {
          // Response isn't JSON
        }

        if (response.ok && responseData?.return === true) {
          // Fast2SMS returns: { return: true, request_id: "...", message: "..." }
          return {
            status: SmsStatus.PROVIDER_ACCEPTED,
            providerResponse: {
              httpStatus: response.status,
              success: true,
              messageId: responseData?.request_id || null,
            },
          };
        }

        // Error response
        const { retryable, category } = classifyError(
          response.status,
          responseData?.message || ""
        );

        return {
          status: SmsStatus.FAILED,
          error: `HTTP ${response.status}: ${sanitizeErrorMessage(responseData?.message || "Unknown error")}`,
          errorCategory: category,
          retryable,
          providerResponse: { httpStatus: response.status },
        };
      } catch (err) {
        clearTimeout(timeoutHandle);

        if (err.name === "AbortError") {
          return {
            status: SmsStatus.UNKNOWN_OUTCOME,
            error: "Request timed out — delivery status unknown",
            errorCategory: "timeout",
            retryable: false,
          };
        }

        return {
          status: SmsStatus.UNKNOWN_OUTCOME,
          error: `Network error: ${sanitizeErrorMessage(err.message)}`,
          errorCategory: "network_error",
          retryable: false,
        };
      }
    },
  };
}

// ── Mock SMS Provider ────────────────────────────────────────────────────
// Used for dry-run testing and automated tests.
// Validates the entire flow without contacting the real provider.

/**
 * Create a mock SMS provider for testing.
 * @param {object} [options]
 * @param {boolean} [options.shouldFail=false] — Simulate provider failure
 * @param {string} [options.failureReason] — Custom failure reason
 * @param {Array} [options.sentLog] — Array to push sent messages to (for assertions)
 * @returns {object} Mock provider
 */
export function createMockProvider(options = {}) {
  const { shouldFail = false, failureReason, sentLog = [] } = options;

  return {
    name: "mock",

    async sendReminder({ recipientId, phoneE164, reminderEventId, templateVariables }) {
      // Validate inputs exactly like the real provider
      const phoneResult = validateIndianPhone(phoneE164);
      if (!phoneResult.valid) {
        return { status: SmsStatus.FAILED, error: phoneResult.error, errorCategory: "validation" };
      }

      // Validate rotationName (required)
      const rotationName = templateVariables.rotationName || "";
      const nameResult = validateTemplateVar(rotationName, "rotationName", 60);
      if (!nameResult.valid) {
        return { status: SmsStatus.FAILED, error: nameResult.error, errorCategory: "validation" };
      }

      if (shouldFail) {
        return {
          status: SmsStatus.FAILED,
          error: failureReason || "Mock provider simulated failure",
          errorCategory: "provider_error",
        };
      }

      // Log the send for test assertions
      const logEntry = {
        recipientId,
        phone: maskPhone(phoneE164),
        reminderEventId,
        templateVariables,
        timestamp: new Date().toISOString(),
      };
      sentLog.push(logEntry);

      return {
        status: SmsStatus.PROVIDER_ACCEPTED,
        providerResponse: {
          httpStatus: 200,
          success: true,
          messageId: `mock-${Date.now()}-${recipientId}`,
        },
      };
    },
  };
}

// ── Utility ──────────────────────────────────────────────────────────────

/**
 * Mask a phone number for safe logging.
 * "+919876543210" → "+91****3210"
 * @param {string} phone
 * @returns {string}
 */
export function maskPhone(phone) {
  if (!phone || phone.length < 8) return "****";
  return phone.slice(0, 3) + "****" + phone.slice(-4);
}

/**
 * Sanitize error messages to prevent leaking sensitive data.
 * @param {string} message
 * @returns {string}
 */
function sanitizeErrorMessage(message) {
  if (!message) return "Unknown error";
  // Remove anything that looks like an API key, token, or phone number
  return message
    .replace(/[A-Za-z0-9\-_]{20,}/g, "[REDACTED]")
    .replace(/\+?\d{10,}/g, "[PHONE]")
    .slice(0, 200);
}
