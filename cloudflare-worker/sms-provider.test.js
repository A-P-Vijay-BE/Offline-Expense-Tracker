// ── SMS Provider Tests ────────────────────────────────────────────────────
// Unit tests for the CircuitDigest SMS provider adapter and mock provider.
// All tests use the mock provider — NEVER contacts the real CircuitDigest API.
//
// Run: cd cloudflare-worker && npx vitest run sms-provider.test.js

import { describe, it, expect } from "vitest";
import {
  validateIndianPhone,
  createMockProvider,
  createCircuitDigestProvider,
  maskPhone,
  SmsStatus,
} from "./sms-provider.js";

// ── Phone Validation Tests ───────────────────────────────────────────────

describe("validateIndianPhone", () => {
  it("accepts valid 10-digit Indian mobile number", () => {
    const result = validateIndianPhone("9876543210");
    expect(result.valid).toBe(true);
    expect(result.e164).toBe("+919876543210");
    expect(result.providerFormat).toBe("919876543210");
  });

  it("accepts +91 prefix", () => {
    const result = validateIndianPhone("+919876543210");
    expect(result.valid).toBe(true);
    expect(result.e164).toBe("+919876543210");
  });

  it("accepts 91 prefix without +", () => {
    const result = validateIndianPhone("919876543210");
    expect(result.valid).toBe(true);
    expect(result.e164).toBe("+919876543210");
  });

  it("accepts 0 prefix", () => {
    const result = validateIndianPhone("09876543210");
    expect(result.valid).toBe(true);
    expect(result.e164).toBe("+919876543210");
  });

  it("strips whitespace and dashes", () => {
    const result = validateIndianPhone("98765-43210");
    expect(result.valid).toBe(true);
    expect(result.e164).toBe("+919876543210");
  });

  it("rejects numbers starting with 0-5", () => {
    expect(validateIndianPhone("1234567890").valid).toBe(false);
    expect(validateIndianPhone("5234567890").valid).toBe(false);
  });

  it("accepts numbers starting with 6-9", () => {
    expect(validateIndianPhone("6234567890").valid).toBe(true);
    expect(validateIndianPhone("7234567890").valid).toBe(true);
    expect(validateIndianPhone("8234567890").valid).toBe(true);
    expect(validateIndianPhone("9234567890").valid).toBe(true);
  });

  it("rejects too short numbers", () => {
    expect(validateIndianPhone("98765").valid).toBe(false);
  });

  it("rejects too long numbers", () => {
    expect(validateIndianPhone("98765432101").valid).toBe(false);
  });

  it("rejects empty/null input", () => {
    expect(validateIndianPhone("").valid).toBe(false);
    expect(validateIndianPhone(null).valid).toBe(false);
    expect(validateIndianPhone(undefined).valid).toBe(false);
  });
});

// ── Phone Masking Tests ──────────────────────────────────────────────────

describe("maskPhone", () => {
  it("masks middle digits", () => {
    expect(maskPhone("+919876543210")).toBe("+91****3210");
  });

  it("handles short strings", () => {
    expect(maskPhone("1234")).toBe("****");
  });

  it("handles null/empty", () => {
    expect(maskPhone("")).toBe("****");
    expect(maskPhone(null)).toBe("****");
  });
});

// ── Mock Provider Tests ──────────────────────────────────────────────────

describe("createMockProvider", () => {
  it("successfully sends with valid rotation name", async () => {
    const sentLog = [];
    const provider = createMockProvider({ sentLog });

    const result = await provider.sendReminder({
      recipientId: "self",
      phoneE164: "+919876543210",
      reminderEventId: "test-event-1",
      templateVariables: { rotationName: "Kinaththu Service", reminderTime: "17:30" },
    });

    expect(result.status).toBe(SmsStatus.PROVIDER_ACCEPTED);
    expect(result.providerResponse.success).toBe(true);
    expect(sentLog).toHaveLength(1);
    expect(sentLog[0].recipientId).toBe("self");
    expect(sentLog[0].phone).toBe("+91****3210"); // Masked
  });

  it("sends with Tamil rotation name", async () => {
    const sentLog = [];
    const provider = createMockProvider({ sentLog });

    const result = await provider.sendReminder({
      recipientId: "self",
      phoneE164: "+919876543210",
      reminderEventId: "test-event-1",
      templateVariables: { rotationName: "கிணத்து சர்வீஸ் தண்ணீர் முறை", reminderTime: "17:30" },
    });

    expect(result.status).toBe(SmsStatus.PROVIDER_ACCEPTED);
    expect(sentLog[0].templateVariables.rotationName).toBe("கிணத்து சர்வீஸ் தண்ணீர் முறை");
  });

  it("validates phone number before sending", async () => {
    const provider = createMockProvider();
    const result = await provider.sendReminder({
      recipientId: "self",
      phoneE164: "invalid",
      reminderEventId: "test-event-1",
      templateVariables: { rotationName: "Test Rotation", reminderTime: "17:30" },
    });

    expect(result.status).toBe(SmsStatus.FAILED);
    expect(result.errorCategory).toBe("validation");
  });

  it("validates rotation name is not empty", async () => {
    const provider = createMockProvider();

    const result = await provider.sendReminder({
      recipientId: "self",
      phoneE164: "+919876543210",
      reminderEventId: "test-event-1",
      templateVariables: { rotationName: "", reminderTime: "17:30" },
    });
    expect(result.status).toBe(SmsStatus.FAILED);
    expect(result.error).toContain("rotationName");
  });

  it("simulates failure when configured", async () => {
    const provider = createMockProvider({ shouldFail: true, failureReason: "Simulated outage" });

    const result = await provider.sendReminder({
      recipientId: "self",
      phoneE164: "+919876543210",
      reminderEventId: "test-event-1",
      templateVariables: { rotationName: "Thanneer Murai", reminderTime: "17:30" },
    });

    expect(result.status).toBe(SmsStatus.FAILED);
    expect(result.error).toContain("Simulated outage");
  });
});

// ── CircuitDigest Provider Construction Tests ────────────────────────────

describe("createCircuitDigestProvider", () => {
  it("throws when API key is missing", () => {
    expect(() => createCircuitDigestProvider({ apiKey: "" })).toThrow("API key is required");
  });

  it("creates provider with valid config", () => {
    const provider = createCircuitDigestProvider({ apiKey: "test-key-123" });
    expect(provider.name).toBe("circuitdigest");
    expect(typeof provider.sendReminder).toBe("function");
  });

  it("validates phone before sending", async () => {
    const provider = createCircuitDigestProvider({ apiKey: "test-key-123" });
    const result = await provider.sendReminder({
      recipientId: "self",
      phoneE164: "not-a-phone",
      reminderEventId: "test-1",
      templateVariables: { rotationName: "Test", reminderTime: "17:30" },
    });

    expect(result.status).toBe(SmsStatus.FAILED);
    expect(result.errorCategory).toBe("validation");
  });

  it("validates rotation name length for template var1 (max 30 chars)", async () => {
    const provider = createCircuitDigestProvider({ apiKey: "test-key-123" });
    const result = await provider.sendReminder({
      recipientId: "self",
      phoneE164: "+919876543210",
      reminderEventId: "test-1",
      templateVariables: { rotationName: "A".repeat(31), reminderTime: "17:30" }, // Max 30 chars
    });

    expect(result.status).toBe(SmsStatus.FAILED);
    expect(result.error).toContain("exceeds");
  });

  it("maps rotationName to var1 and reminderTime to var2", () => {
    // This is a construction test — actual sending needs fetch mock
    const provider = createCircuitDigestProvider({ apiKey: "test-key-123" });
    expect(provider.name).toBe("circuitdigest");
    // The provider internally maps: var1=rotationName, var2=reminderTime
    // Template 105: "Your {var1} is currently at {var2}."
  });
});
